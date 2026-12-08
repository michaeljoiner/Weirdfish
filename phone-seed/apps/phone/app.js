// Phone: the phone's dialer, address book and call screen (docs/CALLS.md). Every call, from any calling app, comes from
// the call framework in phone-server (shell/calls.mjs, /api/calls and the `call` event); this page only shows it and
// sends the buttons. History is kept by the framework (~/.local/share/phone/calls.json). Contacts are kept on the phone
// by shell/contacts.mjs (/api/contacts/*, ~/.local/share/phone/contacts.json); nothing here talks to the network.
// It is the SIM's dialer (owner 2026-11-27): calls go over the mobile network (shell/cellular.mjs, /api/cellular) and
// texts open Messages. It says nothing about other calling apps (owner, #36: a plain SIM dialer). Their calls still ring here, show
// on the call screen and land in Recents with the app's name, and calling one back from Recents uses that app again,
// as on Android and iOS.
// Emergency numbers are refused by the server with a plain reason (cellular.mjs isEmergency); nothing here pretends.
"use strict";
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
// Every call has a 15 s timeout and answers {ok:false, error} instead of throwing (callers read r.code too).
const api = async (path, body) => {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(path, { ...(body ? { method: "POST", body: JSON.stringify(body) } : {}), signal: ctl.signal });
    return await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
  } catch (e) { return { ok: false, error: e.name === "AbortError" ? "The phone did not answer in time." : "Could not reach the phone." }; }
  finally { clearTimeout(t); }
};
const haptic = PK.haptic;
const SVG = {
  call: '<path d="M21 16.9v3a2 2 0 01-2.2 2 19.8 19.8 0 01-8.6-3.1 19.5 19.5 0 01-6-6A19.8 19.8 0 013 4.2 2 2 0 015 2h3a2 2 0 012 1.7c.1 1 .4 1.9.7 2.8a2 2 0 01-.5 2.1L9.1 9.9a16 16 0 006 6l1.3-1.3a2 2 0 012.1-.4c.9.3 1.9.6 2.8.7a2 2 0 011.7 2z"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3.5 7l8.5 6.5L20.5 7"/>',
  at: '<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 006 0v-1a10 10 0 10-3.9 7.9"/>',
  star: '<path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.8-5.2-2.8-5.2 2.8 1-5.8-4.3-4.1 5.9-.8z"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.01"/>',
  plus: '<path d="M12 5v14M5 12h14"/>', more: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>' };
const svg = (icon, fill) => `<svg class="pk-i" viewBox="0 0 24 24"${fill ? ' style="fill:currentColor"' : ""}>${SVG[icon]}</svg>`;
const ib = (icon, label, fn) => { const b = el("button", "pk-ib pk-accent"); b.innerHTML = `<svg class="pk-i" viewBox="0 0 24 24">${SVG[icon]}</svg>`; b.setAttribute("aria-label", label); b.onclick = fn; return b; };
const KEYS = [["1", ""], ["2", "ABC"], ["3", "DEF"], ["4", "GHI"], ["5", "JKL"], ["6", "MNO"], ["7", "PQRS"], ["8", "TUV"], ["9", "WXYZ"], ["*", ""], ["0", "+"], ["#", ""]];
const TITLES = { favorites: "Favorites", recents: "Recents", contacts: "Contacts", keypad: "Keypad", voicemail: "Voicemail" };
const T9 = { a: 2, b: 2, c: 2, d: 3, e: 3, f: 3, g: 4, h: 4, i: 4, j: 5, k: 5, l: 5, m: 6, n: 6, o: 6, p: 7, q: 7, r: 7, s: 7, t: 8, u: 8, v: 8, w: 9, x: 9, y: 9, z: 9 };
const PTYPES = ["mobile", "home", "work", "main", "other", "fax"];

let C = { calls: [], ringing: null, active: null, route: "earpiece", providers: [], voice: {} };
let CELL = { sim: "unknown" };     // GET /api/cellular and the `cellular` event: sim, operator, registration, dial
const simReady = () => CELL.sim === "ready";
const simLocked = () => CELL.sim === "pin" || CELL.sim === "puk";
// Call sound for mobile calls (shell/callaudio.mjs): CELL.audio "on" | "failed" | "off" for the call in progress. Only a
// failure is worth a line on the call screen.
const callHint = () => (CELL.audio === "failed" ? "Call sound didn't start. Try Speaker." : "");
// the call list; it was named history, which hid window.history, so history.replaceState threw on a deep link (#149)
let callLog = [], seenAt = 0, seenThen = 0, contacts = [], filter = "all", tab = "keypad", number = "", editMode = false;
try { tab = localStorage.getItem("phone.tab") || "keypad"; } catch (e) { /* no storage */ }

// A touch is followed by an emulated mouse press 20 to 40 ms later: drop pointer events that come from it.
let lastTouch = 0;
addEventListener("touchstart", () => { lastTouch = Date.now(); }, { capture: true, passive: true });
const fromMouseAfterTouch = (e) => e.pointerType === "mouse" && Date.now() - lastTouch < 500;

// ---------- formatting ----------
function fmt(n) {
  const d = String(n || "").replace(/[^\d+]/g, "");
  const m = d.match(/^(?:\+?1)?(\d{3})(\d{3})(\d{4})$/);
  if (m) return `(${m[1]}) ${m[2]}-${m[3]}`;
  return n || "";
}
const tail10 = (n) => String(n || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "").slice(-10);
const initials = (s) => (String(s || "").match(/[A-Za-z0-9]/g) || ["#"]).slice(0, 1).join("").toUpperCase() + ((String(s || "").trim().split(/\s+/)[1] || "")[0] || "").toUpperCase();
function when(ms) {
  const d = new Date(ms), now = new Date();
  if (d.toDateString() === now.toDateString()) return PK.time(d);
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  if (now - d < 6 * 864e5) return d.toLocaleDateString([], { weekday: "long" });
  return d.toLocaleDateString([], { month: "numeric", day: "numeric", year: "2-digit" });
}
const whenLong = (ms) => new Date(ms).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const dur = (s) => (s >= 3600 ? Math.floor(s / 3600) + ":" + String(Math.floor(s / 60) % 60).padStart(2, "0") : Math.floor(s / 60)) + ":" + String(s % 60).padStart(2, "0");
const RESULT = { missed: "Missed", incoming: "Incoming", outgoing: "Outgoing", declined: "Declined" };
const hue = (s) => { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; };
function avatar(c, size) {
  const a = el("span", "avatar" + (size ? " " + size : ""));
  const nm = (c && c.name) || "";
  if (c && c.photo && c.id) {
    const i = el("img"); i.alt = ""; i.loading = "lazy"; i.decoding = "async"; i.src = `/api/contacts/photo?id=${c.id}&v=${c.updated || 0}`;   // lazy: a long contact list fetched every photo at once (#149)
    i.onerror = () => { i.remove(); a.textContent = initials(nm); };
    a.append(i);
  } else {
    a.textContent = nm ? initials(nm) : "";
    if (!nm) a.classList.add("anon");
    else a.style.background = `hsl(${hue(nm)} 35% 42%)`, a.style.color = "#fff";
  }
  return a;
}

// ---------- tabs ----------
// One header over five scrollers: the large title collapses by the visible tab's scroll position.
function syncHeader() { $("hdr").classList.toggle("pk-collapsed", tab !== "keypad" && $("tab-" + tab).scrollTop > 30); }
document.querySelectorAll(".tab").forEach((s) => s.addEventListener("scroll", () => { if (s.id === "tab-" + tab) syncHeader(); }, { passive: true }));
function show(t) {
  tab = t;
  try { localStorage.setItem("phone.tab", t); } catch (e) { /* no storage */ }
  document.querySelectorAll(".tab").forEach((s) => { s.hidden = s.id !== "tab-" + t; });
  $("title").textContent = TITLES[t];
  $("navtitle").textContent = t === "keypad" ? "" : TITLES[t];
  $("hdr").classList.toggle("kp", t === "keypad");
  syncHeader();
  if (t !== "recents") editMode = false;
  head();
  if (t === "recents") loadHistory(true);
  if (t === "contacts") loadContacts();
}
function head() {
  const acts = $("head-acts");
  acts.textContent = "";
  if (tab === "recents" && callLog.length) {
    if (editMode) { const c = el("button", "pk-tb", "Clear"); c.style.color = "var(--danger)"; c.onclick = clearAll; acts.append(c); }
    const b = el("button", "pk-tb" + (editMode ? " pk-on" : ""), editMode ? "Done" : "Edit");
    b.onclick = () => { editMode = !editMode; head(); paintHistory(); };
    acts.append(b);
  }
  if (tab === "favorites") acts.append(ib("plus", "Add favorite", addFav));
  if (tab === "contacts") acts.append(ib("more", "More", contactsMenu), ib("plus", "New contact", () => editContact(null)));
}

// ---------- placing a call, texts, email ----------
// provider: only for calling back a Recents row that came through another calling app while that app can dial;
// otherwise the server uses the SIM.
async function call(num, name, provider) {
  const n = String(num || "").replace(/[^\d+*#]/g, "");
  if (!n) return;
  haptic("click");
  if (provider === "cellular" || !dialers().some((x) => x.id === provider)) provider = undefined;
  const r = await api("/api/calls/dial", { number: n, name: name || undefined, provider });
  if (r.code === "emergency") { haptic("error"); note(r.error); return; }
  if (!r.ok) { haptic("error"); note(r.code === "locked" ? "Unlock the phone to place a call." : (r.error || "Could not place the call") + "."); }
  else note("");
}
// Texts: the Messages app (a new or the existing conversation with that number), which says so when there is no SIM.
function message(num) {
  const d = String(num || "").replace(/[^\d+]/g, "");
  if (!d) return;
  const e164 = d.startsWith("+") ? d : d.length === 10 ? "+1" + d : d.length === 11 && d[0] === "1" ? "+" + d : "+" + d;
  api("/api/navigate", { view: "app", app: "messages", link: "to=" + encodeURIComponent(d.length <= 6 ? d : e164) });
}
const mailTo = (addr) => api("/api/open", { url: "https://mail.google.com/mail/?view=cm&fs=1&to=" + encodeURIComponent(addr) });
let noteTimer = 0;
function note(text, action) {
  const n = $("note");
  n.textContent = text;
  if (action) { const b = el("button", "", action.label); b.onclick = action.run; n.append(b); }
  n.hidden = !text;
}
function flash(text) { PK.toast(text, 4000); }
function voiceNote() { paintVia(); }      // the call list changed: the line under the keypad follows the SIM
const dialers = () => (C.providers || []).filter((x) => x.canDial);
const mobileOk = () => dialers().some((x) => x.id === "cellular");
// Under the keypad: the SIM's state, that calls over the mobile network don't work yet (KNOWN-ISSUES.md: no real call
// has been made) and that emergency calls don't either, said plainly with no other app to point to (owner, #36).
function paintVia() {
  const box = $("via");
  box.textContent = "";
  let t;
  if (mobileOk()) t = "Connected to " + (CELL.operator || "the mobile network") + ".";
  else if (simLocked()) t = "The SIM card is locked.";
  else if (CELL.sim === "missing") t = "No SIM card.";
  else if (simReady()) t = "No mobile network right now.";
  else t = "Waiting for the SIM card.";
  box.append(document.createTextNode(t + " Calls over the mobile network aren't supported on this phone yet, and emergency calls (911) can't be made."));
  if (simLocked()) { const b = el("button", "via-link", "Unlock SIM"); b.onclick = () => api("/api/navigate", { view: "settings", section: "mobile" }); box.append(" ", b); }
  const vm = $("vm-text");
  if (vm) vm.textContent = "For your carrier's voicemail, call your voicemail number" + (simReady() ? "" : " once a SIM card is in") + ".";
}

// ---------- keypad, with T9 matching on contact names ----------
function buildPad(box, onKey) {
  for (const [d, l] of KEYS) {
    const b = el("button", "key");
    b.append(el("b", "", d), el("small", "", l));
    b.onclick = () => { haptic("tick"); onKey(d); };
    if (d === "0") {          // long press 0 gives +
      PK.longPress(b, () => onKey("+"), { haptic: "press", filter: (e) => !fromMouseAfterTouch(e) });
      b.onclick = () => { haptic("tick"); onKey("0"); };
    }
    box.append(b);
  }
}
const t9of = (s) => String(s).toLowerCase().replace(/[a-z]/g, (ch) => T9[ch]).replace(/[^0-9]/g, "");
function t9Matches(digits) {
  if (!/^[2-9]\d*$/.test(digits) || digits.length > 12) return [];
  const out = [];
  for (const c of contacts) {
    if (!c.t9) continue;
    let hit = null, rank = 9;
    if (c.t9.words.some((w) => w.startsWith(digits))) { rank = 0; }
    else if (c.t9.full.startsWith(digits)) rank = 1;
    else if (digits.length >= 3 && c.t9.full.includes(digits)) rank = 2;
    if (rank < 9) { hit = c.phones.find((p) => p.type === "mobile") || c.phones[0]; if (hit) out.push({ c, p: hit, rank }); }
    if (out.length > 40) break;
  }
  return out.sort((a, b) => a.rank - b.rank || a.c.name.localeCompare(b.c.name)).slice(0, 3);
}
function paintNumber() {
  $("dialed").textContent = fmt(number);
  $("addc").hidden = !number; $("padgap").hidden = !!number;
  const t = tail10(number);
  const hit = t.length >= 7 && contacts.find((c) => c.phones.some((p) => tail10(p.number) === t));
  $("dialed-name").textContent = hit ? hit.name : "";
  const box = $("t9");
  box.textContent = "";
  if (!hit) {
    for (const m of t9Matches(number)) {
      const b = el("button", "t9-chip");
      b.append(el("b", "", m.c.name), el("small", "", (m.p.type ? m.p.type + " " : "") + fmt(m.p.number)));
      b.onclick = () => { haptic("tick"); number = m.p.number.replace(/[^\d+*#]/g, ""); paintNumber(); };
      box.append(b);
    }
  }
}
buildPad($("pad"), (d) => { if (number.length < 24) { number += d; paintNumber(); } });
$("back").onclick = () => { haptic("tick"); number = number.slice(0, -1); paintNumber(); };
$("back").oncontextmenu = (e) => { e.preventDefault(); number = ""; paintNumber(); };
{   // a long press on delete clears everything
  PK.longPress($("back"), () => { number = ""; paintNumber(); }, { haptic: "press", filter: (e) => !fromMouseAfterTouch(e) });
  $("back").onclick = () => { haptic("tick"); number = number.slice(0, -1); paintNumber(); };
}
$("dial").onclick = () => {
  if (!number) { const last = callLog.find((h) => h.direction === "out"); if (last) { number = last.number; paintNumber(); } return; }
  call(number, $("dialed-name").textContent);
};
$("addc").onclick = () => unknownSheet(number);

// ---------- recents ----------
async function loadHistory(markSeen) {
  const r = await api("/api/calls/history");
  callLog = r.items || [];
  if (markSeen) {
    seenThen = r.seenAt || 0;           // calls newer than this are still new while this view is up
    api("/api/calls/history/seen", {}).then((x) => { if (x.ok) seenAt = x.seenAt; paintBadge(); });
  } else seenAt = r.seenAt || 0;
  paintHistory();
  paintBadge();
  head();
}
function paintBadge() {
  const n = tab === "recents" ? 0 : callLog.filter((h) => h.result === "missed" && h.at > seenAt).length;
  const b = $("badge");
  b.hidden = !n;
  b.textContent = n > 99 ? "99+" : n;
}
// Consecutive calls with the same number and the same kind (missed or not) share a row, as in iOS.
function groupHistory(items) {
  const out = [];
  for (const h of items) {
    const g = out[out.length - 1];
    const kind = h.result === "missed" ? "m" : "o";
    if (g && g.kind === kind && g.number === h.number && g.name === h.name && g.items.length < 99) g.items.push(h);
    else out.push({ kind, number: h.number, name: h.name, contactId: h.contactId, items: [h] });
  }
  return out;
}
function paintHistory() {
  const box = $("recents");
  box.textContent = "";
  const items = callLog.filter((h) => filter === "all" || h.result === "missed");
  $("norecents").hidden = items.length > 0;
  box.hidden = !items.length;
  $("norecents-t").textContent = filter === "missed" ? "No missed calls" : "No calls yet";
  $("norecents-d").textContent = filter === "missed" ? "Missed calls show up here." : "Calls you make and get show up here.";
  for (const g of groupHistory(items)) {
    const h = g.items[0];
    const row = el("div", "pk-row row");
    if (editMode) {
      const del = el("button", "minus", "\u2212"); del.setAttribute("aria-label", "Delete");
      del.onclick = async () => { for (const x of g.items) await api("/api/calls/history/delete", { id: x.id }); loadHistory(); };
      row.append(del);
    }
    const unseen = h.result === "missed" && h.at > seenThen && seenThen !== 0;
    const main = el("button", "main");
    main.append(el("div", "nm" + (h.result === "missed" ? " missed" : "") + (unseen ? " unseen" : ""), (h.name || fmt(h.number) || "Unknown") + (g.items.length > 1 ? ` (${g.items.length})` : "")));
    main.append(el("div", "sub", [(h.direction === "out" ? "\u2197 " : h.result === "missed" ? "\u2199 " : "\u2199 ") + (RESULT[h.result] || h.result), h.name ? fmt(h.number) : "", h.providerLabel].filter(Boolean).join(" \u00b7 ")));
    main.onclick = () => h.number && call(h.number, h.name, h.provider);
    const w = el("span", "when", when(h.at));
    const more = el("button", "more"); more.innerHTML = svg("info");
    more.setAttribute("aria-label", "Call details");
    more.onclick = () => details(h);
    row.append(main, w, more);
    box.append(row);
  }
}
document.querySelectorAll("#seg button").forEach((b) => (b.onclick = () => {
  filter = b.dataset.f;
  haptic("click");
  document.querySelectorAll("#seg button").forEach((x) => x.classList.toggle("pk-on", x === b));
  paintHistory();
}));
async function clearAll() {
  sheet("Clear all recent calls?", [["Clear all", async () => { await api("/api/calls/history/delete", { all: true }); editMode = false; await loadHistory(); }, true]]);
}
function details(h) {
  const c = h.contactId && contacts.find((x) => x.id === h.contactId);
  openCard(c || { id: "", name: "", phones: [{ number: h.number, type: "" }], emails: [], unknown: true });
}

// ---------- favorites (contacts with the star) ----------
function favList() { return contacts.filter((c) => c.favorite && c.phones.length); }
function paintFavs() {
  const box = $("favs");
  box.textContent = "";
  const favs = favList();
  $("nofavs").hidden = favs.length > 0;
  box.hidden = !favs.length;
  for (const c of favs) {
    const p = c.phones.find((x) => x.type === "mobile") || c.phones[0];
    const row = el("div", "pk-row row");
    const main = el("button", "main");
    main.append(el("div", "nm", c.name), el("div", "sub", (p.type ? p.type + " " : "") + fmt(p.number)));
    main.onclick = () => call(p.number, c.name);
    const more = el("button", "more"); more.innerHTML = svg("info"); more.setAttribute("aria-label", "Contact");
    more.onclick = () => openCard(c);
    row.append(avatar(c), main, more);
    box.append(row);
  }
}
function addFav() {
  pickContact("Add favorite", async (c) => { await api("/api/contacts/favorite", { id: c.id, on: true }); await loadContacts(); });
}

// ---------- contacts ----------
async function loadContacts() {
  const r = await api("/api/contacts");
  if (!r.ok) return;
  contacts = (r.items || []).map(prep);
  contacts.sort((a, b) => a.sort.localeCompare(b.sort, undefined, { sensitivity: "base" }));
  paintContacts(); paintFavs(); paintNumber();
  if (pops.card && cardFor) { const c = cardFor.id && contacts.find((x) => x.id === cardFor.id); if (c) renderCard(c); else if (cardFor.id) closePage("card"); }
}
function prep(c) {
  const words = String(c.name || "").split(/\s+/).filter(Boolean).map(t9of).filter(Boolean);
  c.t9 = words.length ? { words, full: words.join("") } : null;
  c.sort = String(c.name || "#").toLowerCase();
  c.search = [c.name, c.org, ...c.emails.map((m) => m.email), ...c.phones.map((p) => p.number)].join(" ").toLowerCase();
  c.digits = c.phones.map((p) => p.number.replace(/\D/g, ""));
  return c;
}
function paintContacts() {
  const q = $("search").value.trim().toLowerCase();
  const qd = q.replace(/\D/g, "");
  const box = $("contacts");
  box.textContent = "";
  const items = contacts.filter((c) => !q || c.search.includes(q) || (qd.length >= 3 && c.digits.some((d) => d.includes(qd))));
  $("nocontacts").hidden = contacts.length > 0;
  $("searchbox").hidden = !contacts.length;
  $("ccount").textContent = items.length ? `${items.length} contact${items.length > 1 ? "s" : ""}` : contacts.length ? "No matches" : "";
  let sec = "", grp = null;
  const letters = new Set();
  for (const c of items) {
    const ch = (c.name || "#").trim().charAt(0).toUpperCase();
    const L = /[A-Z]/.test(ch) ? ch : "#";
    if (L !== sec) { sec = L; const h = el("div", "sec", L); h.dataset.l = L; grp = el("div", "pk-group"); box.append(h, grp); letters.add(L); }
    const row = el("div", "pk-row row crow");
    const main = el("button", "main");
    main.append(el("div", "nm", c.name || fmt(c.phones[0] && c.phones[0].number)));
    const sub = c.org && c.name !== c.org ? c.org : c.phones[0] ? fmt(c.phones[0].number) : (c.emails[0] || {}).email || "";
    if (sub) main.append(el("div", "sub", sub));
    main.onclick = () => openCard(c);
    row.append(avatar(c), main);
    if (c.favorite) row.append((() => { const s = el("span", "star"); s.innerHTML = svg("star", true); return s; })());
    grp.append(row);
  }
  paintIndex(letters, !q);
}
function paintIndex(letters, on) {
  const ix = $("index");
  ix.textContent = "";
  ix.hidden = !on || letters.size < 3;
  for (const L of "ABCDEFGHIJKLMNOPQRSTUVWXYZ#") { const s = el("span", letters.has(L) ? "" : "dim", L); s.dataset.l = L; ix.append(s); }
}
{ // A-Z index: drag along it to jump
  const ix = $("index"), bub = $("bubble");
  const jump = (e) => {
    if (fromMouseAfterTouch(e)) return;
    const r = ix.getBoundingClientRect();
    const n = ix.children.length;
    let i = Math.floor(((e.clientY - r.top) / r.height) * n);
    i = Math.max(0, Math.min(n - 1, i));
    // the nearest letter that has contacts at or after the touched one
    let L = null;
    for (let k = i; k < n && !L; k++) if (!ix.children[k].classList.contains("dim")) L = ix.children[k].dataset.l;
    for (let k = i; k >= 0 && !L; k--) if (!ix.children[k].classList.contains("dim")) L = ix.children[k].dataset.l;
    if (!L) return;
    const h = $("contacts").querySelector(`.sec[data-l="${L}"]`);
    if (h) $("tab-contacts").scrollTop = h.offsetTop - $("searchbox").offsetHeight - 10;
    if (bub.textContent !== L) haptic("tick");
    bub.textContent = L; bub.hidden = false;
  };
  ix.onpointerdown = (e) => { if (fromMouseAfterTouch(e)) return; ix.setPointerCapture(e.pointerId); jump(e); };
  ix.onpointermove = (e) => { if (ix.hasPointerCapture(e.pointerId)) jump(e); };
  ix.onpointerup = ix.onpointercancel = () => { bub.hidden = true; bub.textContent = ""; };
}
// one repaint per pause in typing, not per key: each repaint rebuilt every contact row (#149)
let searchQ = 0;
$("search").oninput = () => { clearTimeout(searchQ); searchQ = setTimeout(paintContacts, 150); };
$("empty-add").onclick = () => editContact(null);
$("empty-import").onclick = importFromFiles;

function contactsMenu() {
  sheet("Contacts", [
    ["Import a vCard file", importFromFiles],
    contacts.length && ["Export all as vCard", exportAll],
    ["Import from the old address book", async () => { const r = await api("/api/contacts/import", { source: "eds" }); flash(r.ok ? `Added ${r.added} contact${r.added === 1 ? "" : "s"} from the old address book.` : r.error || "Import failed."); loadContacts(); }],
  ]);
}
async function importFromFiles() {
  const r = await api("/api/contacts/files");
  const files = r.files || [];
  if (!files.length) {
    sheet("No vCard files found", [["How to import", () => flash("Put a .vcf file in Downloads (receive it with Share, or copy it over USB), then try again.")]]);
    return;
  }
  sheet("Import from Downloads", files.slice(0, 8).map((f) => [f.name, async () => {
    const x = await api("/api/contacts/import", { file: f.name });
    flash(x.ok ? `Imported ${x.added}, skipped ${x.skipped} already in your contacts.` : x.error || "Import failed.");
    loadContacts();
  }]));
}
async function exportAll() {
  const r = await api("/api/contacts/export", {});
  if (!r.ok) return flash(r.error || "Export failed.");
  flash(`Saved ${r.count} contacts to Downloads as ${r.name}.`);
  sheet(`Saved ${r.name} to Downloads`, [["Share\u2026", () => api("/api/share/sheet", { files: [r.path], title: r.name, from: "phone" })]]);
}

// ---------- pages (contact card, editor, pickers) ----------
const PAGES = ["pick", "edit", "card"];
// Each page is a kit pushed screen (PK.push): slides in from the right, Back or the left-edge swipe pops it.
const pops = {};
const pageBody = (id) => $(id).querySelector(":scope > .pk-scroll");
function openPage(id) {
  const p = $(id), b = pageBody(id);
  if (b) b.scrollTop = 0;
  if (pops[id]) return;
  p.dataset.pkKeep = "";
  p.setAttribute("aria-hidden", "false");
  pops[id] = PK.push(p, { onPop: () => {
    pops[id] = null; p.setAttribute("aria-hidden", "true");
    if (id === "card") cardFor = null;
    setTimeout(() => { if (!pops[id]) p.textContent = ""; }, 320);
  } });
}
function closePage(id) { if (pops[id]) pops[id](); }
function closePages() { for (const id of PAGES) closePage(id); }
// left/right: [label, fn]; left[2] true makes it a back button (chevron + the screen it returns to).
function pageInit(id, title, left, right) {
  const p = $(id);
  p.textContent = "";
  const h = el("header", "pk-header"), nav = el("div", "pk-nav");
  const l = el("button", left[2] ? "pk-back" : "pk-tb", left[0]); l.onclick = left[1];
  nav.append(l, el("span", "pk-nav-title", title));
  if (right) { const r = el("button", "pk-tb pk-on", right[0]); r.onclick = right[1]; nav.append(r); } else nav.append(el("span", "pk-ib"));
  h.append(nav);
  const body = el("div", "pk-scroll");
  p.append(h, body);
  return body;
}

// Choose a contact (favorites, "add to existing contact").
function pickContact(title, done) {
  const p = pageInit("pick", title, ["Cancel", () => closePage("pick")]);
  const s = el("input"); s.type = "search"; s.placeholder = "Search";
  const sw = el("div", "pk-search"); sw.append(s);
  const list = el("div", "pk-group");
  const paint = () => {
    list.textContent = "";
    const q = s.value.trim().toLowerCase();
    for (const c of contacts.filter((x) => !q || x.search.includes(q)).slice(0, 80)) {
      const row = el("div", "pk-row row"), main = el("button", "main");
      main.append(el("div", "nm", c.name), el("div", "sub", c.phones[0] ? fmt(c.phones[0].number) : (c.emails[0] || {}).email || ""));
      main.onclick = () => { closePage("pick"); done(c); };
      row.append(avatar(c), main);
      list.append(row);
    }
  };
  s.oninput = paint;
  const wrap = el("div", "pad16"); wrap.append(sw, list);
  p.append(wrap);
  paint();
  openPage("pick");
}

// A photo from the Photos library (no file chooser on this phone): square crop, 256 px.
async function pickPhoto(done) {
  const p = pageInit("pick", "Choose a photo", ["Cancel", () => closePage("pick")]);
  const grid = el("div", "pgrid");
  p.append(grid);
  openPage("pick");
  const r = await api("/api/photos/library");
  const imgs = (r.items || []).filter((i) => i.k === "i").slice(0, 240);
  if (!r.ok) { p.append(Object.assign(el("div", "pk-empty"), { innerHTML: "<b>Couldn't load photos</b>" + (r.error || "") })); return; }
  if (!imgs.length) p.append(Object.assign(el("div", "pk-empty"), { innerHTML: "<b>No photos yet</b>Photos you take or save show up here." }));
  for (const it of imgs) {
    const b = el("button", "pcell");
    const im = el("img"); im.loading = "lazy"; im.decoding = "async"; im.alt = ""; im.src = "/api/photos/thumb?id=" + encodeURIComponent(it.id);
    b.append(im);
    b.onclick = async () => {
      const src = new Image();
      src.onload = () => {
        const c = document.createElement("canvas"); c.width = c.height = 256;
        const s = Math.min(src.naturalWidth, src.naturalHeight);
        c.getContext("2d").drawImage(src, (src.naturalWidth - s) / 2, (src.naturalHeight - s) / 2, s, s, 0, 0, 256, 256);
        closePage("pick");
        done(c.toDataURL("image/jpeg", 0.85));
      };
      src.src = "/api/photos/thumb?id=" + encodeURIComponent(it.id) + "&size=512";
    };
    grid.append(b);
  }
}

// ---------- the contact card ----------
let cardFor = null;
function openCard(c) { cardFor = c; renderCard(c); openPage("card"); }
function renderCard(c) {
  cardFor = c;
  const old = pageBody("card"), keep = old ? old.scrollTop : 0;
  const known = !!c.id;
  const p = pageInit("card", "", [TITLES[tab], () => closePage("card"), true], known ? ["Edit", () => editContact(c)] : null);
  const top = el("div", "ctop");
  top.append(avatar(c, "big"));
  top.append(el("div", "cname", c.name || fmt(c.phones[0] && c.phones[0].number) || "Unknown"));
  if (c.org && c.org !== c.name) top.append(el("div", "corg", c.org));
  if (!known) top.append(el("div", "corg", "Not in your contacts"));
  p.append(top);
  const num = (c.phones.find((x) => x.type === "mobile") || c.phones[0] || {}).number;
  const mail = c.emails[0] && c.emails[0].email;
  const acts = el("div", "cacts");
  const act = (label, glyph, fn, off, on) => {
    const b = el("button", "cact" + (on ? " on" : ""));
    const gi = el("i"); gi.innerHTML = svg(glyph, glyph === "star" && on); b.append(gi, el("span", "", label));
    b.disabled = !!off;
    b.onclick = fn;
    acts.append(b);
  };
  act("Call", "call", () => call(num, c.name), !num);
  act("Message", "mail", () => message(num), !num);
  act("Email", "at", () => mail && mailTo(mail), !mail);
  if (known) act("Favorite", "star", async () => { await api("/api/contacts/favorite", { id: c.id, on: !c.favorite }); loadContacts(); }, false, c.favorite);
  p.append(acts);
  p.append(el("div", "cnote", (simReady() ? "Calls and messages go over your SIM." : "Calls and messages go over your SIM; there is no SIM card in now.") +
    " Emergency calls (911) aren't supported on this phone."));

  const group = (title) => { const g = el("div", "cgroup"); if (title) g.append(el("div", "gt", title)); p.append(g); return g; };
  if (c.phones.length) {
    const g = group();
    for (const ph of c.phones) {
      const r = el("div", "crow2");
      const b = el("button", "cfield");
      b.append(el("small", "", ph.type || "phone"), el("span", "v", fmt(ph.number)));
      b.onclick = () => call(ph.number, c.name);
      const m = el("button", "cside"); m.innerHTML = svg("mail"); m.setAttribute("aria-label", "Message"); m.onclick = () => message(ph.number);
      r.append(b, m);
      g.append(r);
    }
  }
  if (c.emails.length) {
    const g = group();
    for (const m of c.emails) { const b = el("button", "cfield"); b.append(el("small", "", m.type || "email"), el("span", "v", m.email)); b.onclick = () => mailTo(m.email); g.append(b); }
  }
  if (c.address || c.birthday) {
    const g = group();
    // The address opens in Google Maps (apps/google-maps catches maps.google.com links).
    if (c.address) { const b = el("button", "cfield"); b.append(el("small", "", "address"), el("span", "v", c.address)); b.onclick = () => api("/api/open", { url: "https://maps.google.com/maps?q=" + encodeURIComponent(c.address) }); g.append(b); }
    if (c.birthday) {
      const f = el("div", "cfield"); const d = new Date(c.birthday + "T12:00:00");
      f.append(el("small", "", "birthday"), el("span", "v", isNaN(d) ? c.birthday : d.toLocaleDateString([], { month: "long", day: "numeric", year: "numeric" }))); g.append(f);
    }
  }
  if (c.note) { const g = group(); const f = el("div", "cfield"); f.append(el("small", "", "notes"), el("span", "v pre", c.note)); g.append(f); }

  const tails = new Set(c.phones.map((x) => tail10(x.number)).filter((t) => t.length >= 7));
  const mine = callLog.filter((h) => tails.has(tail10(h.number))).slice(0, 12);
  if (mine.length) {
    const g = group("Recent calls");
    for (const h of mine) {
      const r = el("div", "hrow");
      r.append(el("span", "hd" + (h.result === "missed" ? " missed" : ""), RESULT[h.result] || h.result), el("span", "hs", whenLong(h.at) + (h.duration ? " \u00b7 " + dur(h.duration) : "")),
        el("span", "hp", h.providerLabel || ""));
      g.append(r);
    }
  }
  const g = group();
  if (known) {
    const sh = el("button", "cbtn", "Share contact");
    sh.onclick = async () => { const r = await api("/api/contacts/export", { id: c.id, tmp: true }); if (r.ok) api("/api/share/sheet", { files: [r.path], title: r.name, from: "phone" }); else flash(r.error || "Could not share."); };
    g.append(sh);
    const del = el("button", "cbtn danger", "Delete contact");
    del.onclick = () => sheet(`Delete ${c.name || "this contact"}?`, [["Delete contact", async () => { await api("/api/contacts/delete", { id: c.id }); closePage("edit"); closePage("card"); loadContacts(); }, true]]);
    g.append(del);
  } else {
    const n = c.phones[0] && c.phones[0].number;
    const a = el("button", "cbtn", "Create new contact"); a.onclick = () => editContact({ phones: [{ number: n, type: "mobile" }], emails: [] });
    const b = el("button", "cbtn", "Add to existing contact");
    b.onclick = () => pickContact("Add number to", async (x) => { await api("/api/contacts/save", { contact: { ...x, phones: [...x.phones, { number: n, type: "mobile" }] } }); await loadContacts(); const nc = contacts.find((y) => y.id === x.id); if (nc) openCard(nc); });
    const cp = el("button", "cbtn", "Copy number"); cp.onclick = () => { if (!navigator.clipboard) return flash("Couldn't copy it."); navigator.clipboard.writeText(n).then(() => {}, () => flash("Couldn't copy it.")); /* success: the system Copied chip (#198) */ };
    const del = el("button", "cbtn danger", "Delete these calls");
    del.onclick = async () => { for (const h of callLog.filter((x) => tail10(x.number) === tail10(n))) await api("/api/calls/history/delete", { id: h.id }); closePage("card"); loadHistory(); };
    g.append(a, b, cp, del);
  }
  p.append(el("div", "spacer"));
  p.scrollTop = keep;
}
function unknownSheet(n) {
  sheet(fmt(n), [["Create new contact", () => editContact({ phones: [{ number: n, type: "mobile" }], emails: [] })],
    ["Add to existing contact", () => pickContact("Add number to", async (x) => { await api("/api/contacts/save", { contact: { ...x, phones: [...x.phones, { number: n, type: "mobile" }] } }); await loadContacts(); const nc = contacts.find((y) => y.id === x.id); if (nc) openCard(nc); })]]);
}

// ---------- the editor ----------
function editContact(c) {
  const isNew = !c || !c.id;
  const d = { first: "", last: "", org: "", phones: [], emails: [], address: "", birthday: "", note: "", ...(c || {}) };
  d.phones = (d.phones || []).map((x) => ({ ...x })); d.emails = (d.emails || []).map((x) => ({ ...x }));
  if (!d.phones.length) d.phones.push({ number: "", type: "mobile" });
  let photoData = null, photoGone = false;      // a new picture (data URL) or the picture removed
  const p = $("edit");
  p.textContent = "";
  const form = el("div", "form");
  const inp = (ph, val, type, max) => { const i = el("input"); i.placeholder = ph; i.value = val || ""; if (type) i.type = type; i.maxLength = max || 100; i.autocomplete = "off"; return i; };
  const ph = el("div", "eavatar");
  const paintPhoto = () => {
    ph.textContent = "";
    const shown = photoGone ? null : photoData ? { photo: true, id: "", name: "" } : c && c.photo ? c : null;
    if (photoData && !photoGone) { const a = el("span", "avatar big"); const i = el("img"); i.src = photoData; a.append(i); ph.append(a); }
    else ph.append(avatar(shown && !photoData ? c : { name: [d.first, d.last].join(" ").trim() || d.org }, "big"));
    const b = el("button", "pk-link addphoto", (photoData && !photoGone) || (c && c.photo && !photoGone) ? "Change photo" : "Add photo");
    b.onclick = () => sheet("Photo", [["Choose from Photos", () => pickPhoto((url) => { photoData = url; photoGone = false; paintPhoto(); })],
      ((photoData && !photoGone) || (c && c.photo && !photoGone)) && ["Remove photo", () => { photoData = null; photoGone = true; paintPhoto(); }, true]]);
    ph.append(b);
  };
  paintPhoto();
  const first = inp("First name", d.first, "text", 80), last = inp("Last name", d.last, "text", 80), org = inp("Company", d.org, "text", 100);
  form.append(ph, first, last, org);
  const typeSel = (list, val) => { const s = el("select"); for (const t of list) { const o = el("option", "", t); o.value = t; s.append(o); } s.value = list.includes(val) ? val : list[0]; return s; };
  const phoneBox = el("div", "multi"), mailBox = el("div", "multi");
  const phoneRows = [], mailRows = [];
  const addRow = (box, rows, list, kind, val, type) => {
    const r = el("div", "mrow");
    const s = typeSel(list, type);
    const i = inp(kind === "tel" ? "Phone" : "Email", val, kind, 200); i.inputMode = kind === "tel" ? "tel" : "email";
    const x = el("button", "mx", "\u2212"); x.setAttribute("aria-label", "Remove");
    const row = { s, i, r };
    x.onclick = () => { r.remove(); rows.splice(rows.indexOf(row), 1); };
    r.append(x, s, i); box.append(r); rows.push(row);
  };
  d.phones.forEach((x) => addRow(phoneBox, phoneRows, PTYPES, "tel", x.number, x.type));
  d.emails.forEach((x) => addRow(mailBox, mailRows, ["home", "work", "other"], "email", x.email, x.type));
  const addP = el("button", "addrow", "+ add phone"); addP.onclick = () => addRow(phoneBox, phoneRows, PTYPES, "tel", "", "mobile");
  const addM = el("button", "addrow", "+ add email"); addM.onclick = () => addRow(mailBox, mailRows, ["home", "work", "other"], "email", "", "home");
  const addr = inp("Address", d.address, "text", 300), bd = inp("Birthday", d.birthday, "date", 10);
  const bdl = el("label", "lbl", "Birthday"); bdl.append(bd);
  const nt = el("textarea"); nt.placeholder = "Notes"; nt.value = d.note || ""; nt.maxLength = 4000; nt.rows = 3;
  form.append(phoneBox, addP, mailBox, addM, addr, bdl, nt);
  const err = el("div", "ferr");
  form.append(err);
  if (!isNew) {
    const del = el("button", "cbtn danger", "Delete contact");
    del.onclick = () => sheet(`Delete ${c.name}?`, [["Delete contact", async () => { await api("/api/contacts/delete", { id: c.id }); closePage("edit"); closePage("card"); loadContacts(); }, true]]);
    form.append(del);
  }
  const save = async () => {
    const body = { ...(isNew ? {} : { id: c.id }), first: first.value, last: last.value, org: org.value, address: addr.value, birthday: bd.value, note: nt.value,
      phones: phoneRows.map((r) => ({ number: r.i.value, type: r.s.value })).filter((x) => /\d/.test(x.number)),
      emails: mailRows.map((r) => ({ email: r.i.value.trim(), type: r.s.value })).filter((x) => x.email),
      favorite: c && c.favorite };
    const r = await api("/api/contacts/save", { contact: body });
    if (!r.ok) { err.textContent = r.error || "Could not save."; return; }
    if (photoData) await api("/api/contacts/photo", { id: r.contact.id, data: photoData });
    else if (photoGone && c && c.photo) await api("/api/contacts/photo", { id: r.contact.id });
    closePage("edit");
    await loadContacts();
    const nc = contacts.find((x) => x.id === r.contact.id);
    if (nc) { cardFor = nc; if (pops.card) renderCard(nc); else openCard(nc); }
  };
  pageInit("edit", isNew ? "New contact" : "Edit contact", ["Cancel", () => closePage("edit")], ["Done", save]).append(form);
  openPage("edit");
}

// ---------- action sheet: items are [label, run, danger] ----------
function sheet(title, items) {
  return PK.actions(title, items.filter(Boolean).map((it) => ({ label: it[0], run: it[1], danger: !!it[2] })));
}

// ---------- the call screen ----------
let tick = 0, typed = "", ended = 0, shown = null;
function paintCall() {
  const c = C.ringing && !C.active ? C.ringing : C.active;
  const box = $("call");
  clearInterval(tick);
  if (!c) {
    if (shown && !ended) { ended = setTimeout(() => { ended = 0; shown = null; box.classList.remove("on", "keys"); box.setAttribute("aria-hidden", "true"); loadHistory(tab === "recents"); }, 1200);
      $("c-status").textContent = "Call ended"; }
    return;
  }
  clearTimeout(ended); ended = 0;
  if (!shown || shown.id !== c.id) { typed = ""; $("c-typed").textContent = ""; box.classList.remove("keys"); }
  shown = c;
  box.classList.add("on");
  box.setAttribute("aria-hidden", "false");
  box.classList.toggle("ringing", c.state === "ringing");
  $("c-prov").textContent = c.providerLabel + (c.state === "ringing" ? " · Incoming call" : "");
  $("c-name").textContent = c.name || fmt(c.number) || (c.direction === "out" ? "Calling" : "Unknown caller");
  $("c-num").textContent = c.name && c.number ? fmt(c.number) : "";
  const status = () => {
    if (c.state === "ringing") return "";
    if (c.state === "dialing") return "Calling…";
    if (c.state === "held") return "On hold";
    return c.connectedAt ? dur(Math.max(0, Math.round((Date.now() - c.connectedAt) / 1000))) : "";
  };
  $("c-status").textContent = status();
  if (c.state === "active") tick = setInterval(() => { $("c-status").textContent = status(); }, 1000);
  const caps = c.caps || {};
  $("c-mute").classList.toggle("on", !!c.muted);
  $("c-mute").disabled = !caps.mute;
  $("c-keys").disabled = !caps.dtmf;
  $("c-hold").disabled = !caps.hold;
  $("c-hold").classList.toggle("on", !!c.held);
  $("c-spk").classList.toggle("on", C.route === "speaker");
  $("c-end").disabled = !caps.hangup;
  $("c-hint").textContent = c.provider === "cellular" ? (c.state === "ringing" ? "" : callHint()) : c.state !== "ringing" && !caps.hangup ? `End this call in ${c.providerLabel}.` : "";
}
const send = async (path, body) => { haptic("click"); const r = await api(path, { id: shown && shown.id, ...body }); if (r && r.ok === false && r.error) $("c-hint").textContent = r.error; };
$("c-answer").onclick = () => send("/api/calls/answer");
$("c-decline").onclick = () => send("/api/calls/decline");
$("c-end").onclick = () => send("/api/calls/hangup");
$("c-mute").onclick = () => send("/api/calls/mute", { on: !(shown && shown.muted) });
$("c-hold").onclick = () => send("/api/calls/hold", { on: !(shown && shown.held) });
$("c-spk").onclick = () => send("/api/calls/route", { route: C.route === "speaker" ? "earpiece" : "speaker" });
$("c-keys").onclick = () => { haptic("tick"); $("call").classList.toggle("keys"); };
buildPad($("c-pad"), (d) => { typed += d; $("c-typed").textContent = typed.slice(-18); api("/api/calls/dtmf", { id: shown && shown.id, digits: d }); });

// Back: sheets and pages first (the kit's stack), then the call's keypad, then Keypad; the call screen stays while a call runs.
let tabsCtl = null;
window.phoneBack = () => {
  if ($("call").classList.contains("keys")) { $("call").classList.remove("keys"); return true; }
  if (tab !== "keypad" && !$("call").classList.contains("on")) { tabsCtl.select("keypad"); return true; }
  return false;
};

// ---------- state ----------
async function load() {
  const [r, cell] = await Promise.all([api("/api/calls"), api("/api/cellular")]);
  if (cell && cell.ok) CELL = cell;
  if (r && r.ok) { C = r; paintCall(); voiceNote(); } else paintVia();
}
function watch() {
  const es = new EventSource("/api/events");
  es.onmessage = (m) => {
    let ev; try { ev = JSON.parse(m.data); } catch (e) { return; }
    if (ev.type === "call") { const had = C.active || C.ringing; C = ev; paintCall(); voiceNote(); if (had && !C.active && !C.ringing) loadHistory(tab === "recents"); }
    else if (ev.type === "contacts") loadContacts();
    else if (ev.type === "cellular") { CELL = ev; paintVia(); if (C.active || C.ringing) paintCall(); }
  };
  es.onerror = () => { if (es.readyState === EventSource.CLOSED) setTimeout(watch, 3000); };
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) { load(); loadHistory(tab === "recents"); loadContacts(); } });
tabsCtl = PK.tabs($("tabs"), (t) => { closePages(); show(t); }, { key: false, initial: tab });
load();
// A deep link from system search (ui lane, board #71): #contact=ID opens that contact's card.
const deepContact = new URLSearchParams(location.hash.slice(1)).get("contact");
// #dial=NUMBER (a tel: link from the browser, /usr/local/bin/phone-open-scheme, board #357): the number waits on the
// keypad, never dialled by itself. Also when the app is already open (hash change).
function deepDial() {
  const d = new URLSearchParams(location.hash.slice(1)).get("dial");
  if (d == null) return;
  number = d.replace(/[^0-9+*#]/g, "").slice(0, 32);
  if (tab !== "keypad") tabsCtl.select("keypad");
  paintNumber();
  window.history.replaceState(null, "", location.pathname);
}
deepDial();
addEventListener("hashchange", deepDial);
loadContacts().catch(() => {}).then(() => {
  const c = deepContact && contacts.find((x) => x.id === deepContact);
  if (c) openCard(c);
  if (location.hash) window.history.replaceState(null, "", location.pathname);
});
if (tab !== "recents") loadHistory();
watch();
