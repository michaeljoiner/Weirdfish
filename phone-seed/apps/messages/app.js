"use strict";
// Messages (passcode lane, board #67, issue #979): conversations, the conversation screen with its composer, a new
// message with contact suggestions. Back end: shell/messages.mjs (/api/messages/*), names from /api/contacts.
// With no SIM the note at the top says so, the composer is off, and nothing pretends to send.
// MMS (board #225): pictures in the bubbles (/api/messages/part), group conversations (a thread with members), a
// picture button that takes photos from the Photos library (this phone has no file chooser) and shrinks them to fit
// a picture message. All of it is off until the server says status.mms (mmsd-tng with a working SIM).
const $ = (id) => document.getElementById(id);
const api = (p, body) => {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 20000);
  return fetch(p, { ...(body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), signal: ctl.signal })
    .then((r) => r.json()).catch(() => ({ ok: false, error: "The phone did not answer" })).finally(() => clearTimeout(t));
};
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
let touchAt = -1e9;          // WebKitGTK's emulated mouse after a touch (as the other apps)
for (const t of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) window.addEventListener(t, (e) => {
  if (e.pointerType === "touch") touchAt = performance.now();
  else if (e.pointerType === "mouse" && performance.now() - touchAt < 500) e.stopImmediatePropagation();
}, true);

let status = { ready: false, why: "" }, threads = [], contacts = [], conv = null;    // conv: {id, address, members, el, list, pop}
const MMS_MAX = 950000, PIC_MAX = 600000, PICS = 4;      // bytes a picture message may carry (shell/mms.mjs LIMITS.total is 1 MB)

// ---------- names ----------
const digits = (s) => String(s || "").replace(/\D/g, "");
// The whole number, as the server normalizes it (shell/messages.mjs normNumber, +1 for 10 digits), so a number from
// another country with the same last digits never borrows a contact's name or lands in the wrong conversation.
function norm(s) {
  const raw = String(s || "").trim(), d = digits(raw);
  if (!d) return raw.toLowerCase();
  if (raw.startsWith("+")) return "+" + d;
  if (d.length <= 6) return d;
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d.startsWith("1")) return "+" + d;
  return "+" + d;
}
function nameFor(addr) {
  const n = norm(addr);
  if (digits(n).length >= 7) for (const c of contacts) for (const p of c.phones || []) if (norm(p.number) === n) return c.name || [c.first, c.last].filter(Boolean).join(" ") || null;
  return null;
}
function pretty(addr) {
  const m = String(addr || "").match(/^\+1(\d{3})(\d{3})(\d{4})$/);
  return m ? "(" + m[1] + ") " + m[2] + "-" + m[3] : addr;
}
const label = (addr) => nameFor(addr) || pretty(addr);
// A thread's title: the name or number, or for a group the first names in a row.
const group = (t) => (t && t.members && t.members.length > 1 ? t.members : null);
const first = (addr) => { const n = nameFor(addr); return n ? n.split(/\s+/)[0] : pretty(addr); };
const tLabel = (t) => (group(t) ? group(t).map(first).join(", ") : label(t.address));
const kb = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1000)) + " KB");
const initials = (s) => { const w = String(s).replace(/[^\p{L}\s]/gu, "").trim().split(/\s+/).filter(Boolean); return w.length ? (w[0][0] + (w[1] ? w[1][0] : "")).toUpperCase() : "#"; };
function when(ms) {
  const d = new Date(ms), now = new Date();
  if (d.toDateString() === now.toDateString()) return PK.time(d);
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  if (now - d < 6 * 86400e3) return d.toLocaleDateString([], { weekday: "long" });
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

// ---------- the list ----------
function renderNote() {
  const n = $("note");
  if (status.ready) { n.hidden = true; return; }
  n.hidden = false;
  n.textContent = "";
  n.append(el("b", "", status.why || "No SIM card"), document.createTextNode("Texts can't be sent or received until a SIM card is in and the phone is on a mobile network. Nothing is queued in the meantime."));
}
function renderThreads() {
  const q = $("search").value.trim().toLowerCase();
  const box = $("threads");
  box.textContent = "";
  const list = threads.filter((t) => !q || tLabel(t).toLowerCase().includes(q) || (group(t) || []).some((a) => label(a).toLowerCase().includes(q)) || t.address.includes(q) || (t.last.body || "").toLowerCase().includes(q));
  $("empty").hidden = list.length > 0;
  if (!list.length) $("empty-d").textContent = q ? "Nothing matches." : status.ready ? "Texts you send and get show up here." : "Once a SIM card is in, texts show up here.";
  for (const t of list) {
    const b = el("button", "ms-thread" + (t.unread ? " unread" : ""));
    b.type = "button";
    const name = tLabel(t), g = group(t);
    const mid = el("div", "ms-mid"), top = el("div", "ms-top");
    top.append(el("b", "", name), el("time", "", when(t.at)));
    const snip = el("div", "ms-snip" + (t.last.status === "failed" ? " ms-failed" : ""), (t.last.dir === "out" ? (t.last.status === "failed" ? "Not sent: " : "You: ") : g && t.last.from ? first(t.last.from) + ": " : "") + t.last.body);
    mid.append(top, snip);
    b.append(el("div", "ms-av" + (g ? " grp" : ""), g ? String(g.length) : initials(nameFor(t.address) || "") || "#"), mid);
    if (t.unread) b.append(el("span", "ms-dot"));
    b.onclick = () => openThread(t.id, t.address, t.members);
    PK.longPress(b, () => threadMenu(t));
    box.append(b);
  }
}
async function threadMenu(t) {
  PK.haptic && PK.haptic("press");
  PK.actions(tLabel(t), [{ label: "Delete conversation", danger: true, run: async () => {
    if (!(await PK.confirm("Delete this conversation?", { ok: "Delete", danger: true, detail: "Its texts are removed from this phone." }))) return;
    const r = await api("/api/messages/delete", { thread: t.id });
    PK.toast(r.ok ? "Deleted" : "Could not delete");
    loadThreads();
  } }]);
}
async function loadThreads() {
  const r = await api("/api/messages/threads");
  if (r.ok) threads = r.threads || [];
  else if (r.code === "locked") threads = [];
  renderThreads();
}
async function loadStatus() {
  const s = await api("/api/messages/status");
  status = s && s.ok ? s : { ready: false, why: "Messages is not available" };
  renderNote();
  if (conv) conv.sync();
}

// ---------- a conversation ----------
async function openThread(id, address, members) {
  members = members && members.length > 1 ? members : null;
  if (conv) conv.pop();
  const scr = el("div", "ms-conv");
  const nav = el("div", "ms-cnav");
  const back = el("button", "ms-back");
  back.type = "button"; back.setAttribute("aria-label", "Back");
  back.append(el("i", "g-back"));
  const who = el("div", "ms-who");
  const nm = nameFor(address);
  if (members) who.append(el("b", "", members.map(first).join(", ")), el("span", "", "Group message, " + members.length + " people"));
  else who.append(el("b", "", nm || pretty(address)), el("span", "", nm ? pretty(address) : "Text message"));
  nav.append(back, who);
  const list = el("div", "ms-list");
  const comp = el("div", "ms-comp");
  const ta = el("textarea");
  ta.rows = 1; ta.placeholder = "Text message"; ta.setAttribute("aria-label", "Message");
  const send = el("button", "ms-send");
  send.type = "button"; send.setAttribute("aria-label", "Send");
  send.append(el("i", "g-send"));
  const count = el("div", "ms-count");
  const pic = el("button", "ms-attach");
  pic.type = "button"; pic.setAttribute("aria-label", "Add a picture");
  pic.append(el("i", "g-picture"));
  const tray = el("div", "ms-tray");
  tray.hidden = true;
  comp.append(pic, ta, send);
  scr.append(nav, list, tray, comp, count);
  const c = { id, address, members, el: scr, list, ta, send, count, tray, msgs: [], atts: [] };    // atts: [{type, name, data, url, size}]
  conv = c;
  c.sync = () => {
    const mms = !!(c.members || c.atts.length);
    const can = status.ready && (ta.value.trim().length > 0 || c.atts.length > 0) && (!mms || status.mms);
    send.disabled = !can;
    ta.disabled = !status.ready;
    pic.classList.toggle("off", !status.mms);
    ta.placeholder = !status.ready ? (status.why || "No SIM card") + ": can't send" : c.members && !status.mms ? "Group messages are not available" : mms ? "Picture message" : "Text message";
    const sg = segs(ta.value);
    count.textContent = !mms && ta.value.length > 40 ? (sg.parts > 1 ? sg.parts + " texts, " : "") + (sg.perPart * sg.parts - sg.units) + " left" : "";
  };
  pic.onclick = () => {
    if (!status.mms) return PK.toast(status.ready ? "Picture messages are not available right now" : "Pictures need a SIM card and mobile data");
    if (c.atts.length >= PICS) return PK.toast("At most " + PICS + " pictures in a message");
    pickPicture(c);
  };
  ta.oninput = () => { ta.style.height = "auto"; ta.style.height = Math.min(140, ta.scrollHeight) + "px"; c.sync(); };
  send.onclick = () => sendNow(c);
  c.pop = PK.push(scr, { onPop: () => { if (conv === c) conv = null; loadThreads(); } });
  back.onclick = () => c.pop();
  c.sync();
  if (id) await loadConv(c);
}
async function loadConv(c) {
  if (!c.id) return;
  const r = await api("/api/messages/thread?id=" + encodeURIComponent(c.id));
  if (!r.ok) return;
  c.msgs = r.messages || [];
  renderConv(c);
  if (c.msgs.some((m) => !m.read)) api("/api/messages/read", { thread: c.id });
}
function renderConv(c) {
  const box = c.list;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.textContent = "";
  c.stick = atBottom || !box.dataset.seen;
  let lastAt = 0, lastFrom = "";
  c.msgs.forEach((m, i) => {
    if (m.at - lastAt > 3600e3) box.append(el("div", "ms-day", when(m.at) + (new Date(m.at).toDateString() === new Date().toDateString() ? "" : ", " + PK.time(new Date(m.at)))));
    lastAt = m.at;
    // in a group, who wrote it, once per run of their messages
    const from = m.dir === "in" ? m.from || "" : "";
    if (c.members && from && from !== lastFrom) box.append(el("div", "ms-from", label(from)));
    lastFrom = from;
    const parts = m.parts || [];
    const b = el("div", "ms-b " + m.dir + (m.dir === "out" ? " " + m.status : "") + (parts.length ? " has-parts" : ""));
    parts.forEach((p, n) => {
      const src = "/api/messages/part?id=" + encodeURIComponent(m.id) + "&n=" + n;
      if (/^image\/(jpeg|png|gif|webp|bmp)$/.test(p.type)) {
        const im = el("img", "ms-pic");
        im.alt = "Picture"; im.decoding = "async"; im.src = src;
        im.onload = () => { if (c.stick) box.scrollTop = box.scrollHeight; };
        im.onerror = () => im.replaceWith(el("div", "ms-file", "Picture (could not be shown)"));
        im.onclick = () => viewPicture(src);
        b.append(im);
      } else if (/^(video|audio)\//.test(p.type)) {
        const v = el(p.type.startsWith("video/") ? "video" : "audio", "ms-media");
        v.controls = true; v.preload = "metadata"; v.playsInline = true; v.src = src;
        b.append(v);
      } else b.append(el("div", "ms-file", (p.name || "Attachment") + ", " + kb(p.size || 0)));
    });
    if (m.body || !parts.length) b.append(el("div", "ms-text", m.body));
    PK.longPress(b, () => bubbleMenu(c, m));
    box.append(b);
    const lastOut = m.dir === "out" && !c.msgs.slice(i + 1).some((x) => x.dir === "out");
    if (m.dir === "out" && (m.status === "failed" || lastOut)) {
      const st = el("div", "ms-st" + (m.status === "failed" ? " failed" : ""));
      if (m.status === "failed") { st.append(document.createTextNode("Not sent. ")); const rt = el("button", "", "Try again"); rt.type = "button"; rt.onclick = () => retry(c, m); st.append(rt); }
      else st.textContent = m.status === "sending" ? "Sending..." : "Sent";
      box.append(st);
    }
  });
  if (c.stick) { box.scrollTop = box.scrollHeight; box.dataset.seen = "1"; }
}
function viewPicture(src) {
  const scr = el("div", "ms-view");
  const back = el("button", "ms-back");
  back.type = "button"; back.setAttribute("aria-label", "Back");
  back.append(el("i", "g-back"));
  const im = el("img");
  im.alt = "Picture"; im.src = src;
  scr.append(back, im);
  const pop = PK.push(scr);
  back.onclick = () => pop();
}

// ---------- pictures to send ----------
// Fit a picture into budget bytes as a JPEG: smaller edge and quality until it does. null when it cannot.
function shrink(img, budget) {
  let edge = 1600, q = 0.82;
  for (let i = 0; i < 7; i++) {
    const k = Math.min(1, edge / Math.max(img.naturalWidth, img.naturalHeight));
    const cv = document.createElement("canvas");
    cv.width = Math.max(1, Math.round(img.naturalWidth * k)); cv.height = Math.max(1, Math.round(img.naturalHeight * k));
    const g = cv.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, cv.width, cv.height);      // a transparent PNG gets a white ground, not black
    g.drawImage(img, 0, 0, cv.width, cv.height);
    const url = cv.toDataURL("image/jpeg", q), data = url.slice(url.indexOf(",") + 1), size = Math.floor(data.length * 3 / 4);
    if (size <= budget) return { type: "image/jpeg", data, url, size };
    edge = Math.round(edge * 0.75); q = Math.max(0.6, q - 0.05);
  }
  return null;
}
function renderTray(c) {
  c.tray.textContent = "";
  c.tray.hidden = !c.atts.length;
  c.atts.forEach((a, i) => {
    const cell = el("div", "ms-att");
    const im = el("img"); im.alt = "Picture " + (i + 1); im.src = a.url;
    const x = el("button", "", "\u00d7");
    x.type = "button"; x.setAttribute("aria-label", "Remove picture " + (i + 1));
    x.onclick = () => { c.atts.splice(i, 1); renderTray(c); c.sync(); };
    cell.append(im, x);
    c.tray.append(cell);
  });
}
async function pickPicture(c) {
  const scr = el("div", "ms-conv");
  const nav = el("div", "ms-cnav");
  const back = el("button", "ms-back");
  back.type = "button"; back.setAttribute("aria-label", "Back");
  back.append(el("i", "g-back"));
  const who = el("div", "ms-who");
  who.append(el("b", "", "Choose a picture"));
  nav.append(back, who);
  const grid = el("div", "ms-grid");
  scr.append(nav, grid);
  const pop = PK.push(scr);
  back.onclick = () => pop();
  const r = await api("/api/photos/library");
  const imgs = ((r && r.items) || []).filter((i) => i.k === "i").slice(0, 300);
  if (!imgs.length) { const e = el("div", "pk-empty"); e.append(el("b", "", r && r.ok ? "No photos yet" : "Couldn't load photos"), el("span", "", r && r.ok ? "Photos you take or save show up here." : (r && r.error) || "")); scr.append(e); return; }
  let busy = false;
  for (const it of imgs) {
    const b = el("button");
    b.type = "button"; b.setAttribute("aria-label", "Picture");
    const im = el("img"); im.loading = "lazy"; im.decoding = "async"; im.alt = ""; im.src = "/api/photos/thumb?id=" + encodeURIComponent(it.id);
    b.append(im);
    b.onclick = () => {
      if (busy) return;
      busy = true; b.classList.add("busy");
      const src = new Image();
      src.onerror = () => { busy = false; b.classList.remove("busy"); PK.toast("That picture can't be sent"); };
      src.onload = () => {
        const used = c.atts.reduce((n, a) => n + a.size, 0);
        const a = MMS_MAX - used > 60000 ? shrink(src, Math.min(PIC_MAX, MMS_MAX - used)) : null;
        if (!a) { busy = false; b.classList.remove("busy"); return PK.toast("No room for another picture in this message"); }
        c.atts.push({ ...a, name: "picture" + (c.atts.length + 1) + ".jpg" });
        renderTray(c); c.sync(); pop();
      };
      src.src = "/api/photos/file?id=" + encodeURIComponent(it.id);
    };
    grid.append(b);
  }
}
function bubbleMenu(c, m) {
  PK.haptic && PK.haptic("press");
  PK.actions((m.parts || []).length ? "Picture message" : "Text", [
    ...(m.body ? [{ label: "Copy", run: () => { try { navigator.clipboard.writeText(m.body).then(() => {}, () => PK.toast("Could not copy")); } catch (e) { PK.toast("Could not copy"); } } }] : []),
    { label: "Delete", danger: true, run: async () => { await api("/api/messages/delete", { id: m.id }); loadConv(c); } },
  ]);
}
async function sendNow(c) {
  const body = c.ta.value, mms = !!(c.members || c.atts.length);
  if ((!body.trim() && !c.atts.length) || !status.ready || (mms && !status.mms)) return;
  c.send.disabled = true;
  // a group or a picture is a picture message (MMS); the server answers "sending" and the result follows as an event
  const r = await api("/api/messages/send", mms ? { to: c.members || c.address, body, attachments: c.atts.map((a) => ({ type: a.type, name: a.name, data: a.data })) } : { to: c.address, body });
  if (r.thread) c.id = r.thread;
  if (r.ok || r.code === "failed") { c.ta.value = ""; c.ta.style.height = ""; c.atts = []; renderTray(c); }
  if (!r.ok) PK.toast(r.code === "failed" ? "Not sent. Tap Try again under it." : r.error || "Could not send");
  c.sync();
  await loadConv(c);
}
async function retry(c, m) {
  const r = await api("/api/messages/retry", { id: m.id });
  if (!r.ok) PK.toast(r.error || "Still not sent");
  loadConv(c);
}

// SMS length, as the server counts it (shell/messages.mjs segments): GSM-7 160/153 a part, else UCS-2 70/67.
const GSM = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà", EXT = "^{}\\[~]|€\f";
function segs(s) {
  let n = 0, gsm = true;
  for (const ch of s) { if (GSM.includes(ch)) n++; else if (EXT.includes(ch)) n += 2; else { gsm = false; break; } }
  if (gsm) return { units: n, parts: Math.max(1, n <= 160 ? 1 : Math.ceil(n / 153)), perPart: n <= 160 ? 160 : 153 };
  const u = [...s].reduce((a, ch) => a + (ch.codePointAt(0) > 0xffff ? 2 : 1), 0);
  return { units: u, parts: u <= 70 ? 1 : Math.ceil(u / 67), perPart: u <= 70 ? 70 : 67 };
}

// ---------- new message ----------
function newMessage() {
  const scr = el("div", "ms-conv");
  const nav = el("div", "ms-cnav");
  const back = el("button", "ms-back");
  back.type = "button"; back.setAttribute("aria-label", "Back");
  back.append(el("i", "g-back"));
  const who = el("div", "ms-who");
  who.append(el("b", "", "New message"));
  nav.append(back, who);
  const to = el("div", "ms-to");
  const inp = el("input");
  inp.type = "text"; inp.inputMode = "tel"; inp.placeholder = "Name or number"; inp.autocomplete = "off";
  const go = el("button", "pk-btn", "Next");
  go.type = "button";
  to.append(el("span", "", "To:"), inp, go);
  const sugg = el("div", "ms-sugg");
  const chips = el("div", "ms-chips");
  chips.hidden = true;
  scr.append(nav, to, chips, sugg);
  const pop = PK.push(scr);
  back.onclick = () => pop();
  // One person opens their conversation at once. "Add" keeps them as a chip for a group message (MMS).
  const picked = [];
  const open = (numbers) => {
    pop();
    if (numbers.length === 1) { const ex = threads.find((t) => !group(t) && norm(t.address) === norm(numbers[0])); return openThread(ex ? ex.id : null, ex ? ex.address : numbers[0]); }
    const members = [...new Set(numbers.map(norm))].sort(), address = members.join(",");
    const ex = threads.find((t) => t.address === address);
    openThread(ex ? ex.id : null, address, members);
  };
  const drawChips = () => {
    chips.textContent = "";
    chips.hidden = !picked.length;
    picked.forEach((n, i) => { const b = el("button", "", label(n) + " \u00d7"); b.type = "button"; b.setAttribute("aria-label", "Remove " + label(n)); b.onclick = () => { picked.splice(i, 1); drawChips(); }; chips.append(b); });
    inp.placeholder = picked.length ? "Add another person" : "Name or number";
  };
  const add = (number) => {
    if (picked.some((n) => norm(n) === norm(number))) return;
    if (picked.length >= 10) return PK.toast("At most 10 people in a group");
    picked.push(number); inp.value = ""; draw(); drawChips(); inp.focus();
  };
  const pick = (number) => (picked.length ? add(number) : open([number]));
  const draw = () => {
    const q = inp.value.trim().toLowerCase();
    sugg.textContent = "";
    if (!q) return;
    const hits = [];
    for (const c of contacts) for (const p of c.phones || []) {
      const n = c.name || [c.first, c.last].filter(Boolean).join(" ");
      if ((n && n.toLowerCase().includes(q)) || (digits(q) && digits(p.number).includes(digits(q)))) hits.push([n || p.number, p.number, p.type]);
    }
    for (const [n, num, type] of hits.slice(0, 12)) {
      const row = el("div", "ms-srow");
      const b = el("button"); b.type = "button"; b.append(document.createTextNode(n), el("span", "", (type ? type + " " : "") + num)); b.onclick = () => pick(num);
      const more = el("button", "ms-add", "Add"); more.type = "button"; more.setAttribute("aria-label", "Add " + n + " to a group message"); more.onclick = () => add(num);
      row.append(b, more);
      sugg.append(row);
    }
  };
  inp.oninput = draw;
  go.onclick = () => {
    const v = inp.value.trim(), typed = digits(v).length >= 3;
    if (v && !typed) return PK.toast("Type a phone number or pick a contact");
    const all = typed ? [...picked.filter((n) => norm(n) !== norm(v)), v] : picked.slice();
    if (!all.length) return PK.toast("Type a phone number or pick a contact");
    open(all);
  };
  setTimeout(() => inp.focus(), 350);
}

// ---------- start ----------
// #to=NUMBER (the Phone app's Message button, a contact card; /api/navigate {app: "messages", link: "to=..."}): that
// person's conversation, or a new one with them. Nothing is sent by itself. Also when the app is already open.
function deepTo() {
  const to = new URLSearchParams(location.hash.slice(1)).get("to");
  if (to == null) return;
  history.replaceState(null, "", location.pathname);
  const n = String(to).replace(/[^\d+]/g, "").slice(0, 20);
  if (n.replace(/\D/g, "").length < 3) return;
  const ex = threads.find((t) => !group(t) && norm(t.address) === norm(n));
  openThread(ex ? ex.id : null, ex ? ex.address : n);
}
addEventListener("hashchange", deepTo);
$("new").onclick = newMessage;
$("search").oninput = renderThreads;
function watch() {
  const es = new EventSource("/api/events");
  es.onmessage = (m) => {
    let ev; try { ev = JSON.parse(m.data); } catch (e) { return; }
    if (ev.type === "messages") { loadThreads(); if (conv && (!ev.thread || ev.thread === conv.id)) loadConv(conv); }
    else if (ev.type === "navigate" && ev.app === "messages" && ev.thread) { const t = threads.find((x) => x.id === ev.thread); if (t) openThread(t.id, t.address, t.members); }
    else if (ev.type === "controls" || ev.type === "unlock") loadStatus();
  };
  es.onerror = () => { if (es.readyState === EventSource.CLOSED) setTimeout(watch, 3000); };
}
(async () => {
  api("/api/contacts").then((r) => { if (r && r.items) { contacts = r.items; renderThreads(); } });
  await Promise.all([loadStatus(), loadThreads()]);
  deepTo();
  watch();
  setInterval(() => { if (!document.hidden) loadStatus(); }, 60000);   // not in the background; back in view it asks at once
  document.addEventListener("visibilitychange", () => { if (!document.hidden) loadStatus(); });
})();
