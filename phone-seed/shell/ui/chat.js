// Agent chat for the home screen: threads, the composer, the session card, the thread view
// and the picker sheets (agent, model, chats). Plain ES module, loaded by app.js.
//
// Data and routes follow the agent chat contract (docs/API.md): GET /api/threads, GET
// /api/threads/:id, POST /api/threads, PATCH and DELETE /api/threads/:id, POST /api/chat,
// /api/steer, /api/stop, /api/retry, GET /api/agents/:id/models and the thread events on
// /api/events. When the server is the old one (GET /api/threads answers 404) the module
// runs in "legacy" mode: one pseudo thread, /api/chat {agent, prompt, fresh} and
// /api/history, as the home screen always did.
//
// Performance rules: DOM writes are batched with one requestAnimationFrame (later()),
// streaming deltas go into a text node at the end of the message, the markdown of a
// streaming message is rendered at most every 100 ms (only its open blocks: settledCut), animations use transform and
// opacity only.

import { probe, useMotion, motionOff, rubber, tracker, now, stop, glide, fadeWith, crossfade, springMove, easeMove, edgePull } from "./settings-motion.js";

// ---------- markdown-lite ----------
// Inline: `code`, **bold**, *italic*, ~~strike~~, [text](url), bare urls.
function makeInline(escapeHtml) {
  return function inline(s) {
    return s.split(/(`[^`\n]+`)/).map((part, i) => {
      if (i % 2) return "<code>" + escapeHtml(part.slice(1, -1)) + "</code>";
      return escapeHtml(part)
        .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?![*\w])/g, "$1<em>$2</em>")
        .replace(/~~([^~\n]+)~~/g, "<s>$1</s>")
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
        .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2">$2</a>');
    }).join("");
  };
}

// Blocks: fenced code (an unterminated fence counts, so streaming text looks right),
// headings, bullet and numbered lists, quotes, tables, rules, paragraphs.
function makeMarkdown(escapeHtml) {
  const inline = makeInline(escapeHtml);
  const cells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  function blocks(chunk) {
    let html = "", list = null, para = [], quote = [], table = [];
    const flushList = () => {
      if (list) html += "<" + list.t + ">" + list.items.map((l) => "<li>" + inline(l) + "</li>").join("") + "</" + list.t + ">";
      list = null;
    };
    const flushPara = () => { if (para.length) html += "<p>" + inline(para.join("\n")).replace(/\n/g, "<br>") + "</p>"; para = []; };
    const flushQuote = () => { if (quote.length) html += "<blockquote>" + inline(quote.join("\n")).replace(/\n/g, "<br>") + "</blockquote>"; quote = []; };
    const flushTable = () => {
      if (!table.length) return;
      const sep = table.length > 1 && /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(table[1]);
      const body = sep ? [table[0], ...table.slice(2)] : table;
      html += '<div class="tbl"><table>' + body.map((r, i) => {
        const tag = sep && i === 0 ? "th" : "td";
        return "<tr>" + cells(r).map((c) => "<" + tag + ">" + inline(c) + "</" + tag + ">").join("") + "</tr>";
      }).join("") + "</table></div>";
      table = [];
    };
    const flushAll = () => { flushList(); flushPara(); flushQuote(); flushTable(); };
    for (const line of chunk.split("\n")) {
      let m;
      if (!line.trim()) { flushAll(); continue; }
      if ((m = line.match(/^\s*(#{1,4})\s+(.*)/))) { flushAll(); html += "<h" + m[1].length + ">" + inline(m[2]) + "</h" + m[1].length + ">"; continue; }
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { flushAll(); html += "<hr>"; continue; }
      if (/^\s*\|.*\|\s*$/.test(line)) { flushList(); flushPara(); flushQuote(); table.push(line); continue; }
      if ((m = line.match(/^\s*>\s?(.*)/))) { flushList(); flushPara(); flushTable(); quote.push(m[1]); continue; }
      if ((m = line.match(/^\s*[-*+]\s+(.*)/))) {
        flushPara(); flushQuote(); flushTable();
        if (list && list.t !== "ul") flushList();
        if (!list) list = { t: "ul", items: [] };
        list.items.push(m[1]);
        continue;
      }
      if ((m = line.match(/^\s*\d+[.)]\s+(.*)/))) {
        flushPara(); flushQuote(); flushTable();
        if (list && list.t !== "ol") flushList();
        if (!list) list = { t: "ol", items: [] };
        list.items.push(m[1]);
        continue;
      }
      flushList(); flushQuote(); flushTable();
      para.push(line);
    }
    flushAll();
    return html;
  }
  return function markdown(src) {
    return String(src || "").split("```").map((chunk, i) => {
      // Some models leave their <think> tags in the answer ("...a template.</think>Committed ..."): drop the tags.
      if (!(i % 2)) return blocks(chunk.replace(/<\/?think>[ \t]*/g, ""));
      // A code block: a bar with the language and Copy, then the code (it scrolls sideways on its own).
      const lang = (chunk.match(/^([\w+#.-]+)\n/) || [])[1] || "";
      return '<pre><div class="cbar"><span class="lang">' + escapeHtml(lang) + '</span><button type="button" class="cpy" aria-label="Copy code">Copy</button></div><code>' +
        escapeHtml(chunk.replace(/^[\w+#.-]*\n/, "").replace(/\n$/, "")) + "</code></pre>";
    }).join("");
  };
}

// Streaming (board #141 item 11): the text up to the last blank line outside a code fence renders the same alone as
// with what follows (a blank line ends every block, and an even number of fences before it keeps the code parity), so
// that part is rendered once and kept; only the rest is parsed again at each render. Returns the cut (an index just
// after "\n\n") at or after `from`, which must itself be such a cut or 0; `from` when there is none yet.
export function settledCut(text, from = 0) {
  let cut = from, inCode = false;
  for (let i = from; i < text.length; i++) {
    if (text.startsWith("```", i)) { inCode = !inCode; i += 2; continue; }
    if (!inCode && text[i] === "\n" && text[i + 1] === "\n") cut = i + 2;
  }
  return cut;
}

// The DOM, fetch and pointer helpers createChat takes (d), for a page that has no app.js of its own: the Agents app
// (apps/agents/main.js). The home page passes app.js's copies, whose gesture() also ends with its other live
// gestures, so this is built only when called: importing chat.js adds no listeners.
export function chatHelpers() {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const toMs = (t) => (typeof t === "number" ? (t < 1e12 ? t * 1000 : t) : Date.parse(t));
  function store(key, val) {
    try { if (val === undefined) return localStorage.getItem(key); localStorage.setItem(key, val); } catch (e) { /* no storage */ }
    return null;
  }
  async function api(path, body) {
    const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(path + " returned " + r.status);
    const text = await r.text();
    return text ? JSON.parse(text) : {};
  }
  // WebKitGTK sends an emulated mouse press 20 to 40 ms after every touch tap: mouse pointer events within 500 ms of a
  // touch are that echo and start nothing (same rule as app.js gesture()).
  let touchSeenAt = -1e9;
  for (const t of ["pointerdown", "pointerup", "pointercancel"]) window.addEventListener(t, (e) => { if (e.pointerType === "touch") touchSeenAt = performance.now(); }, true);
  const mouseEcho = (e) => e.pointerType === "mouse" && performance.now() - touchSeenAt < 500;
  function gesture(elem, h) {
    let g = null;
    const end = (cancelled) => { const done = g; g = null; done.dt = performance.now() - done.t0; if (h.end) h.end(done, cancelled); };
    elem.addEventListener("pointerdown", (e) => {
      if (mouseEcho(e)) return;
      if (g && e.isPrimary && e.pointerId !== g.id) end(true);
      if (g || (h.filter && !h.filter(e))) return;
      g = { id: e.pointerId, type: e.pointerType, x0: e.clientX, y0: e.clientY, t0: performance.now(), dx: 0, dy: 0, moved: false, e };
      if (h.start) h.start(g);
    });
    elem.addEventListener("pointermove", (e) => {
      if (!g || e.pointerId !== g.id) return;
      g.dx = e.clientX - g.x0; g.dy = e.clientY - g.y0; g.ts = e.timeStamp;
      if (!g.moved && Math.hypot(g.dx, g.dy) > 8) { g.moved = true; try { elem.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ } }
      if (h.move) h.move(g);
    });
    elem.addEventListener("pointerup", (e) => { if (g && e.pointerId === g.id) end(false); });
    elem.addEventListener("pointercancel", (e) => { if (g && e.pointerId === g.id) end(true); });
  }
  return { $, el, escapeHtml, toMs, store, api, gesture };
}

const SVG = {
  chev: '<svg viewBox="0 0 24 24"><path d="M7 10l5 5 5-5"/></svg>',
  list: '<svg viewBox="0 0 24 24"><path d="M4 7h16M4 12h16M4 17h10"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  spin: '<svg viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 1-9 9"/></svg>',
};

// Pick another available free model when the current model hits free-tier quota (#39 Decision 5).
export function pickOtherFreeModel(models, currentModel = null) {
  const list = Array.isArray(models) ? models : [];
  const cur = String(currentModel || "").trim();
  return list.find((m) => m && m.id && m.free === true && m.id !== cur) || null;
}

const ERR_TITLE = {
  auth: "Not signed in", "not-installed": "Not installed", "not-paired": "Not paired",
  quota: "Free limit reached", offline: "Offline", exit: "The agent stopped unexpectedly", busy: "Busy", stopped: "Stopped",
};

// A script focus() does not raise squeekboard the way a tap does; ask the shell host for it.
function raiseKeyboard() {
  try { window.webkit.messageHandlers.host.postMessage(JSON.stringify({ op: "osk", show: true })); } catch (e) { /* not hosted */ }
}

const PAGE_IDS = new Set(["prompt", "composer", "send-btn", "plus-btn", "pick-agent", "pick-agent-v", "model-chip", "model-chip-text",
  "pick-effort", "pick-effort-v", "ag-pick", "ag-undo", "ag-new", "ag-hist", "ag-title", "ag-active", "ag-active-list", "ag-recent",
  "ag-recent-list", "ag-empty", "ag-signin", "ag-signin-free"]);

export function createChat(d) {
  const { el, api, toast, haptic, gesture, store, toMs, escapeHtml, state } = d;
  // The page (header, chat box, Working now, Recent) is only in the Agents app (apps/agents). The home screen lost its
  // Agents page (owner 2026-11-14) and runs this for the event stream, the thread sheet and the picker sheets only: there
  // the page's elements are detached stand-ins, so every write to them is a no-op and nothing else needs a guard.
  const hasPage = !!d.$("prompt");
  const stand = {};
  const $ = (id) => d.$(id) || (PAGE_IDS.has(id) ? stand[id] || (stand[id] = document.createElement(id === "prompt" ? "textarea" : "div")) : null);
  if (d.springEasing) useMotion(d.springEasing, d.motionOff);
  const markdown = makeMarkdown(escapeHtml);
  const prompt = $("prompt");
  const trInput = $("tr-input");
  const root = document.documentElement;

  // ---------- state ----------
  const S = {
    legacy: false,          // server without /api/threads
    ready: false,
    threads: [],            // newest first
    active: null,           // active thread id
    msgs: {},               // thread id -> {list: Message[], partial: bool}
    queues: {},             // thread id -> [text]
    hidden: new Set(),      // thread ids on their way out (delete or archive in flight)
    revived: new Set(),     // thread ids put back by Undo or Restore: their row fades in once
    dismissed: null,        // turn id of a finished card the owner swiped away
    undone: null,           // /api/changes turns, for the undo state of old messages
    expanded: false,        // card: list the changed files
    modelsCache: {},        // agent id -> {at, data}
    lastQueuedAt: 0,
  };

  // ---------- small helpers ----------
  const pendingWrites = new Set();
  let rafId = 0;
  function later(fn) {
    pendingWrites.add(fn);
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      const run = [...pendingWrites];
      pendingWrites.clear();
      for (const f of run) { try { f(); } catch (e) { /* one bad write must not stop the rest */ } }
    });
  }
  const setText = (n, s) => { if (n && n.textContent !== s) n.textContent = s; };
  const fmtTime = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  };
  function ago(iso) {
    const ms = toMs(iso);
    if (!ms) return "";
    const s = (Date.now() - ms) / 1000;
    if (s < 60) return "now";
    if (s < 3600) return Math.floor(s / 60) + "m";
    if (s < 86400) return Math.floor(s / 3600) + "h";
    if (s < 172800) return "Yesterday";
    return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
  }
  async function jget(path) {
    const r = await fetch(path);
    if (!r.ok) { const e = new Error(path + " returned " + r.status); e.status = r.status; throw e; }
    return r.json();
  }
  // Any method, JSON body, returns the parsed body even on an error status.
  async function call(method, path, body) {
    try {
      const r = await fetch(path, {
        method, headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await r.text();
      let j = {};
      try { j = text ? JSON.parse(text) : {}; } catch (e) { j = {}; }
      if (j && typeof j === "object" && j.ok === undefined) j.ok = r.ok;
      return j;
    } catch (e) { return { ok: false, error: "Could not reach the phone" }; }
  }
  const idOf = (x) => (x && typeof x === "object" ? x.id : x) || null;
  const agentById = (id) => state.agents.find((a) => a.id === id) || null;
  const nameOf = (id) => { const a = agentById(id); return a ? a.name : id || "Agent"; };
  const modelLabel = (m) => (m ? String(m).split("/").pop() : "");
  const thread = (id) => S.threads.find((t) => t.id === id) || null;
  // Voice assistant turns send a wrapped prompt ('[Voice assistant] The owner asked out loud: "..."
  // Your answer is read aloud ...'); titles and bubbles show only the words the owner said (the same
  // pattern as spoken() in settings.js). A title cut at 60 characters may end inside the quote.
  function voiceWords(s) {
    const m = /^\[Voice assistant(?: task)?\][^"]*"([^"]*)("?)/.exec(String(s || ""));
    if (!m) return null;
    const w = m[1].trim();
    return w ? w + (m[2] || /\u2026$/.test(w) ? "" : "\u2026") : "Voice question";
  }
  const titleOf = (t) => (t && (voiceWords(t.title) || t.title)) || "New chat";
  // One line for a chat's last message (a voice prompt shows as the words said).
  const lastOf = (t) => (t && t.last && t.last.text ? (t.last.role === "user" && voiceWords(t.last.text)) || plainLine(t.last.text) : "");
  const activeThread = () => thread(S.active);
  const curAgent = () => { const t = activeThread(); return !S.legacy && t ? t.agent : state.agent; };
  const visibleThreads = () => S.threads.filter((t) => !S.hidden.has(t.id));
  const cacheOf = (tid) => S.msgs[tid] || (S.msgs[tid] = { list: [], partial: true });
  const activeRunning = () => { const t = activeThread(); return !!(t && t.running); };
  const anyRunning = () => S.threads.some((t) => t.running);

  // ---------- agent logos ----------
  // Logos are SVG files with fill="currentColor", fetched once and inlined so they follow
  // the text color. A letter in a circle stands in when one is missing.
  const logoCache = {};
  function logoInto(host, id, name) {
    const a = agentById(id);
    const url = (a && a.logo) || "/theme/agents/" + id + ".svg";
    if (!logoCache[url]) logoCache[url] = fetch(url).then((r) => (r.ok ? r.text() : null)).catch(() => null);
    logoCache[url].then((svg) => {
      host.classList.add("logo");
      if (svg && svg.includes("<svg")) host.innerHTML = svg;
      else host.innerHTML = '<span class="letter">' + escapeHtml(((a && a.name) || name || id || "?")[0].toUpperCase()) + "</span>";
    });
  }
  function logoEl(id) { const s = el("span", "logo"); logoInto(s, id); return s; }

  // ---------- popups (the + menu) ----------
  function showPopup(rows, anchor) {
    const p = $("popup");
    p.textContent = "";
    for (const r of rows) p.append(r);
    // Under its button (the Agents app's More in the header), else by the composer
    const cr = (anchor && anchor.isConnected ? anchor : $("composer")).getBoundingClientRect();
    const below = cr.top < window.innerHeight / 2;     // the hero composer sits near the top: open under it
    p.style.bottom = below ? "auto" : window.innerHeight - cr.top + 8 + "px";
    p.style.top = below ? cr.bottom + 8 + "px" : "auto";
    p.dataset.below = below ? "1" : "";
    // The header's More menu is the app icon menu's width, on the page's right edge under the button (#992); by the
    // composer it keeps the composer's width (style.css .popup).
    const menu = !!(anchor && anchor.isConnected && rows.length && rows[0].classList.contains("am-row"));
    p.classList.toggle("menu", menu);
    stop(p);
    delete p.dataset.out;
    p.hidden = false;
    // Grows out of the composer with the popup spring; reduce motion shows it in place.
    if (!motionOff()) {
      const dn = p.dataset.below ? -1 : 1;
      p.style.transformOrigin = (menu ? "calc(100% - 24px) " : "30% ") + (p.dataset.below ? "0%" : "100%");
      springMove(p, "pop", (e) => {
        p.style.opacity = String(Math.min(1, e));
        p.style.transform = "translate3d(0," + dn * 10 * (1 - e) + "px,0) scale(" + (0.92 + 0.08 * e) + ")";
      });
    }
  }
  function hidePopups() {
    const p = $("popup");
    $("plus-btn").setAttribute("aria-expanded", "false");
    if (p.hidden || p.dataset.out) return;
    if (motionOff()) { p.hidden = true; return; }
    p.dataset.out = "1";
    stop(p);
    const a = easeMove(p, 140, (e) => { p.style.opacity = String(1 - e); p.style.transform = "scale(" + (1 - 0.04 * e) + ")"; });
    a.onfinish = () => { if (p.dataset.out) { delete p.dataset.out; p.hidden = true; } };
    a.oncancel = () => { delete p.dataset.out; };
  }
  document.addEventListener("pointerdown", (e) => {
    if (!e.target.closest("#popup") && !e.target.closest("#plus-btn")) hidePopups();
  });
  gesture($("popup"), { end(g) { if (g.dy > 40) hidePopups(); } });

  function showPlusMenu() {
    // Rows as the app icon menu draws them (style.css .am-row: 52 px, 16 px text, a line between), one menu look (#992).
    // A trailing icon on each row, as there (ICON below).
    const item = (label, ic, fn) => {
      const r = el("button", "row am-row");
      r.type = "button";
      const i = el("span", "am-ic");
      i.innerHTML = ICON[ic];
      r.append(el("span", "am-label", label), i);
      r.onclick = () => { haptic("tick"); hidePopups(); fn(); };
      return r;
    };
    // The rare actions only: New chat and History are in the page header, a chat opens from its row. The old
    // server has no History sheet, so there the menu opens the one chat instead (the header's History lands here).
    const rows = S.legacy ? [item("Open chat", "open", () => openTranscript())] : [];
    rows.push(item("Undo last change", "undo", undoLast), item("Agent settings", "settings", () => d.settings().open("agents")));
    showPopup(rows, $("plus-btn"));
    $("plus-btn").setAttribute("aria-expanded", "true");
  }

  // ---------- bottom sheets (agent, model, chats) ----------
  const cs = $("csheet"), csPanel = $("cs-panel"), csBody = $("cs-body"), csAct = $("cs-act");
  let csKind = null;
  const csOpen = () => cs.classList.contains("open");

  // The panel rises with the sheet spring from where it is drawn (it may still be going away),
  // follows the finger on the grab bar with a rubber band above the top, and a release hands
  // the finger speed to the spring: down past a third or a flick closes it, else it settles back.
  const csScrim = $("cs-scrim");
  function openSheet(kind, title, act, tall) {
    probe("cs-open " + kind, 0);
    haptic("tap");
    const already = csOpen();
    csKind = kind;
    setText($("cs-title"), title);
    csBody.textContent = "";
    csBody.scrollTop = 0;
    csAct.hidden = !act;
    csAct.onclick = act ? () => { haptic("tap"); act.fn(); } : null;
    if (act) csAct.textContent = act.label;
    csPanel.classList.toggle("tall", !!tall);
    csPanel.classList.toggle("full", tall === "full");
    csPanel.style.transform = "";
    cs.setAttribute("aria-hidden", "false");
    if (already) { csPanel.animate([{ opacity: 0.6 }, { opacity: 1 }], { duration: 200, easing: "ease-out" }); return csBody; }
    const leaving = cs.classList.contains("leaving");
    const y0 = leaving ? now(csPanel).y : 0, o0 = leaving ? now(csScrim).o : 0;
    cs.classList.remove("leaving");
    cs.classList.add("open");
    root.classList.add("cs-open");
    if (motionOff()) { crossfade(csPanel, true); crossfade(csScrim, true); return csBody; }
    const from = leaving ? y0 : csPanel.offsetHeight;
    fadeWith(csScrim, o0, 1, glide(csPanel, [0, from], [0, 0], 0, "sheet"));
    return csBody;
  }
  // v: finger speed (px/s) and y: where the panel is, from a drag.
  function closeSheet(v, y) {
    if (!csOpen()) return false;
    probe("cs-close", 0);
    csKind = null;
    clearTimeout(prepT); prepT = setTimeout(() => root.classList.remove("cs-prep"), 700);
    const y0 = typeof y === "number" ? y : now(csPanel).y, o0 = now(csScrim).o;
    if (typeof v !== "number") v = 0;
    csPanel.style.transform = csScrim.style.opacity = "";
    cs.classList.remove("open");
    cs.classList.add("leaving");
    cs.setAttribute("aria-hidden", "true");
    root.classList.remove("cs-open");
    if (document.activeElement && document.activeElement.classList.contains("cfield")) document.activeElement.blur();
    const fin = () => { if (!csOpen()) cs.classList.remove("leaving"); };
    const a = motionOff() ? crossfade(csPanel, false) : glide(csPanel, [0, y0], [0, csPanel.offsetHeight], v || 0, "sheet");
    fadeWith(csScrim, o0, 0, a);
    if (a) a.onfinish = fin; else fin();
    return true;
  }
  $("cs-scrim").addEventListener("click", () => { haptic("tick"); closeSheet(); });
  // The page recedes (scale and fade of the whole #app) while a sheet is up. Its layer is made when the finger lands on
  // a button that opens a sheet, so the 30 to 40 ms first frame (layer and raster of the page) happens before the tap
  // ends, not inside the open spring. Dropped 0.7 s after the sheet closes, or 2.5 s after a touch that opened none.
  let prepT = 0;
  const prepOff = () => { if (!csOpen() && !cs.classList.contains("leaving")) root.classList.remove("cs-prep"); };   // open: closeSheet drops it
  const prep = () => { root.classList.add("cs-prep"); clearTimeout(prepT); prepT = setTimeout(prepOff, 2500); };
  for (const id of ["model-chip", "pick-agent", "pick-effort", "ag-hist", "tr-chip", "tr-list-btn"]) $(id).addEventListener("pointerdown", prep, { passive: true });
  // Drag a sheet by its grab bar: sheet, its scrim, and the close function. A tap never moves it.
  function sheetDrag(handle, panel, scrim, close, filter) {
    gesture(handle, {
      filter,
      move(g) {
        if (!g.on) {
          if (!g.moved) return;
          g.on = true;
          g.base = now(panel).y;
          g.h = panel.offsetHeight || window.innerHeight;
          g.tr = tracker();
          stop(panel);
          if (scrim) stop(scrim);
          panel.style.transition = "none";
        }
        let y = g.base + g.dy;
        if (y < 0) y = -rubber(-y, 70);
        g.y = y;
        g.tr.add(y);
        panel.style.transform = "translate3d(0," + y + "px,0)";
        if (scrim) scrim.style.opacity = String(Math.max(0, 1 - y / g.h));
      },
      end(g, cancelled) {
        if (!g.on) return;
        const v = g.tr.v() * 1000, y = g.y;
        const shut = !cancelled && y > 0 && (v > 500 || (y > g.h * 0.33 && v > -300));
        panel.style.transition = "";
        if (shut) { haptic("tick"); close(v, y); return; }
        panel.style.transform = "";
        if (scrim) scrim.style.opacity = "";
        const o = scrim ? Math.max(0, 1 - y / g.h) : 1;
        const a = glide(panel, [0, y], [0, 0], v, "sheet");
        if (scrim) fadeWith(scrim, o, 1, a);
      },
    });
  }
  sheetDrag($("cs-head"), csPanel, csScrim, closeSheet);
  // Pulling the list down at its top drags the sheet like its grab bar does (iOS); past either end otherwise it gives like a rubber band (#210).
  {
    let h = 0, on = false;
    edgePull(csBody, {
      top: {
        move(y) {
          if (!on) { on = true; h = csPanel.offsetHeight || window.innerHeight; stop(csPanel); stop(csScrim); csPanel.style.transition = "none"; }
          csPanel.style.transform = "translate3d(0," + y + "px,0)";
          csScrim.style.opacity = String(Math.max(0, 1 - y / h));
        },
        end(y, v, cancelled) {
          if (!on) return;
          on = false;
          csPanel.style.transition = "";
          if (!cancelled && y > 0 && (v > 500 || (y > h * 0.33 && v > -300))) { haptic("tick"); closeSheet(v, y); return; }
          csPanel.style.transform = "";
          csScrim.style.opacity = "";
          const a = glide(csPanel, [0, y], [0, 0], v, "sheet");
          fadeWith(csScrim, Math.max(0, 1 - y / h), 1, a);
        },
      },
    });
  }

  const sheetRow = (cls) => el("button", "cs-row" + (cls ? " " + cls : ""));
  function rowText(title, sub) {
    const t = el("span", "txt");
    t.append(el("span", "nm", title));
    if (sub) t.append(el("span", "sub", sub));
    return t;
  }
  const checkMark = () => { const c = el("span", "ck"); c.innerHTML = SVG.check; return c; };

  // ----- model sheet -----
  async function loadModels(agentId) {
    const hit = S.modelsCache[agentId];
    if (hit && Date.now() - hit.at < 600000) return hit.data;
    const data = await jget("/api/agents/" + encodeURIComponent(agentId) + "/models");
    S.modelsCache[agentId] = { at: Date.now(), data };
    return data;
  }
  const readyAgent = (a) => !!(a && a.installed && (a.loggedIn === true || a.free === true));
  const curModel = (a) => { const t = activeThread(); return (t && t.model) || (a && (a.model || a.defaultModel)) || null; };
  const curEffort = (a) => { const t = activeThread(); return (t && t.effort) || (a && a.effort) || null; };

  async function saveModel(agentId, model, effort, threadId = null) {
    const a = agentById(agentId);
    const t = threadId ? thread(threadId) : activeThread();
    const body = {};
    if (model !== undefined) body.model = model;
    if (effort !== undefined) body.effort = effort;
    if (t && !S.legacy) {
      const r = await call("PATCH", "/api/threads/" + encodeURIComponent(t.id), body);
      if (r.ok && r.thread) upsertThread(r.thread);
      else if (!r.ok) { toast("Could not change the model"); haptic("error"); return false; }
    }
    const saveBody = { model: model !== undefined ? model : curModel(a) };
    if (effort !== undefined) saveBody.effort = effort;
    else if (curEffort(a)) saveBody.effort = curEffort(a);
    call("POST", "/api/agents/" + encodeURIComponent(agentId) + "/model", saveBody);
    if (a) {
      if (model !== undefined) a.model = model;
      if (effort !== undefined) a.effort = effort;
    }
    later(renderChatbar);
    later(renderHead);
    return true;
  }

  async function showModelSheet() {
    const agentId = curAgent();
    const a = agentById(agentId);
    if (!a || !a.models) return;
    const body = openSheet("model", nameOf(agentId) + " model");
    const status = el("div", "cs-empty", "Loading models");
    body.append(status);
    let data;
    try { data = await loadModels(agentId); } catch (e) { data = { models: [], default: null, custom: true, error: "Could not load the model list" }; }
    if (csKind !== "model") return;                    // closed or replaced while loading
    status.remove();
    drawModelSheet(body, a, data);
  }

  // Provider (board #112): signed-in agents and free-tier agents first (each marked clearly), then installed-but-signed-out
  // agents dimmed so nothing disappears and every provider's sign-in state is explicit (#39).
  function showAgentSheet() {
    const body = openSheet("agent", "Provider");
    const cur = curAgent();
    const list = el("div", "cs-list");
    for (const a of state.agents.filter(readyAgent)) {
      const row = sheetRow(a.id === cur ? "sel" : "");
      const freeOnly = !!(a.free && a.loggedIn !== true);
      const sub = freeOnly ? "Not signed in · Free models"
        : "Signed in" + (a.account ? " · " + a.account : "");
      row.append(logoEl(a.id), rowText(a.name, sub));
      if (freeOnly) row.append(el("span", "cs-pill free", "Free"));
      else if (a.loggedIn === true) row.append(el("span", "cs-pill signed", "Signed in"));
      if (a.id === cur) row.append(checkMark());
      row.onclick = () => { haptic("tick"); closeSheet(); if (a.id !== cur) newChat(true, a.id); };
      list.append(row);
    }
    for (const a of state.agents.filter((x) => x.installed && !readyAgent(x))) {
      const row = sheetRow("dim");
      row.append(logoEl(a.id), rowText(a.name, "Not signed in · Tap to sign in"));
      row.onclick = () => { haptic("tick"); closeSheet(); d.settings().open("agents"); };
      list.append(row);
    }
    const set = sheetRow("");
    set.append(rowText("Agent settings", state.agents.some((a) => a.loggedIn === true) ? "Sign in to more agents or sign out" : "Sign in to an agent"));
    set.onclick = () => { haptic("tick"); closeSheet(); d.settings().open("agents"); };
    list.append(set);
    // "While an agent works" (#89): does "Confirm it's you" interrupt a task. The control is on Settings > Agents.
    const trRow = sheetRow("");
    const trSub = el("span", "sub", "Confirm it's you during a task");
    const trTxt = rowText("While an agent works", "");
    trTxt.append(trSub);
    trRow.append(trTxt);
    trRow.onclick = () => { haptic("tick"); closeSheet(); d.settings().open("agents"); };
    list.append(trRow);
    jget("/api/privacy/agent-trust").then((s) => {
      if (s && s.ok) trSub.textContent = (s.mode === "unlocked" ? "Don't ask" : s.mode === "grace" ? "Ask every 15 min" : "Always ask") + " · tap to change";
    }).catch(() => {});
    // the name, which is also the wake phrase (#122): Settings > <name> with the Name field ready to type in
    const nmRow = sheetRow("");
    const nmNow = (typeof window.phoneName === "string" && window.phoneName) || "Agent";
    nmRow.append(rowText("Assistant name and wake word", "\u201cHey " + nmNow + "\u201d or \u201cOK " + nmNow + "\u201d"));
    nmRow.onclick = () => { haptic("tick"); closeSheet(); d.settings().open("agents");
      // Settings is the home page's: from the Agents app the field is in the parent document (d.focusField)
      setTimeout(() => { if (d.focusField) { d.focusField("an-name"); return; } const f = document.getElementById("an-name"); if (f) { f.scrollIntoView({ block: "center" }); f.focus(); f.select(); } }, 450); };
    list.append(nmRow);
    body.append(list);
  }
  // Effort (board #112): the agent's levels, for this chat and the next ones (saveModel).
  function showEffortSheet() {
    const a = agentById(curAgent());
    if (!a || !a.efforts || !a.efforts.length) return;
    const body = openSheet("effort", "Effort");
    const cur = curEffort(a);
    const list = el("div", "cs-list");
    for (const e of a.efforts) {
      const row = sheetRow(e === cur ? "sel" : "");
      row.append(rowText(e));
      if (e === cur) row.append(checkMark());
      row.onclick = async () => { haptic("tick"); if (await saveModel(a.id, undefined, e)) closeSheet(); };
      list.append(row);
    }
    body.append(list);
  }

  function drawModelSheet(body, a, data) {
    const models = data.models || [];
    const def = data.default || a.defaultModel || null;
    const freeOnly = !!(data.freeOnly || (a.free && a.loggedIn !== true));
    if (freeOnly && !data.error) body.append(el("div", "cs-note", "Showing free models while signed out. Sign in to " + a.name + " in Agent settings for all models."));
    if (data.error) body.append(el("div", "cs-note", data.error));
    let filter = null;
    const list = el("div", "cs-list");
    const draw = () => {
      list.textContent = "";
      const q = filter ? filter.value.trim().toLowerCase() : "";
      const cur = curModel(a);
      const active = cur || def;
      let n = 0;
      for (const m of models) {
        if (q && !(m.id + " " + (m.name || "")).toLowerCase().includes(q)) continue;
        n++;
        const row = sheetRow(m.id === active ? "sel" : "");
        const nm = m.name && m.name !== m.id ? m.name : modelLabel(m.id);
        const sub = (m.name && m.name !== m.id ? m.id : "") + (m.id === def ? (m.name && m.name !== m.id ? "  " : "") + "default" : "");
        row.append(rowText(nm, sub.trim()));
        if (m.free || freeOnly) row.append(el("span", "cs-pill free", "Free"));
        if (m.id === active) row.append(checkMark());
        row.onclick = async () => {
          haptic("tick");
          if (await saveModel(a.id, m.id)) closeSheet();
        };
        list.append(row);
      }
      if (!n && q) list.append(el("div", "cs-empty", "No match"));
      if (!models.length && !data.custom) list.append(el("div", "cs-empty", "No models listed"));
    };
    if (models.length > 8) {
      filter = el("input", "cfield");
      filter.type = "search";
      filter.placeholder = "Filter models";
      filter.setAttribute("autocomplete", "off");
      filter.setAttribute("aria-label", "Filter models");
      filter.addEventListener("input", draw);
      body.append(filter);
    }
    draw();
    body.append(list);
    if (data.custom) {
      const wrap = el("div", "custom");
      const row = sheetRow();
      row.append(rowText("Custom model", "Type a model id"));
      const cur = curModel(a);
      const isCustom = cur && !models.some((m) => m.id === cur);
      if (isCustom) { row.append(el("span", "sub tag", modelLabel(cur))); }
      const field = el("div", "cfield-row");
      field.hidden = true;
      const inp = el("input", "cfield");
      inp.type = "text";
      inp.placeholder = "model id";
      inp.setAttribute("autocapitalize", "off");
      inp.setAttribute("autocomplete", "off");
      inp.setAttribute("autocorrect", "off");
      inp.setAttribute("enterkeyhint", "done");
      inp.setAttribute("aria-label", "Custom model id");
      if (isCustom) inp.value = cur;
      const use = el("button", "cs-go", "Use");
      const apply = async () => {
        const v = inp.value.trim();
        if (!v) return;
        haptic("click");
        if (await saveModel(a.id, v)) closeSheet();
      };
      use.onclick = apply;
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); apply(); } });
      field.append(inp, use);
      row.onclick = () => {
        haptic("tick");
        field.hidden = !field.hidden;
        if (!field.hidden) { inp.focus(); later(() => wrap.scrollIntoView({ block: "end" })); }
      };
      wrap.append(row, field);
      body.append(wrap);
    }
  }

  // ----- chats sheet -----
  // Every chat: a New chat row, the chats, then Archived and Recently deleted. Rows take the same
  // swipe and long press as the Agents page (row actions below).
  function threadRow(t) {
    const row = el("button", "trow" + (t.id === S.active ? " sel" : ""));
    row.type = "button";
    row.append(logoEl(t.agent));
    const txt = el("span", "txt");
    const l1 = el("span", "l1");
    l1.append(el("span", "nm", titleOf(t)), el("span", "when", ago(t.updatedAt || t.createdAt)));
    txt.append(l1);
    const last = lastOf(t);
    txt.append(el("span", "sub", last || (t.model ? modelLabel(t.model) : nameOf(t.agent))));
    row.append(txt);
    if (t.running) { const s = el("span", "tspin"); s.append(el("i")); row.append(s); }
    if (t.queued) row.append(el("span", "tbadge", String(t.queued)));
    const c = swipeCell(row, t.id, "sheet");
    row.onclick = () => {
      if (rowBusy(c)) return;
      haptic("tick");
      selectThread(t.id);
    };
    return c.cell;
  }

  // History: a search field that stays, and the list under it, redrawn on every change. The search
  // matches the title, the last message and the agent's name (all already in S.threads).
  let histQ = "";
  const HIST_FIRST = 7;
  let drawGen = 0;
  function drawThreads() {
    if (csKind !== "chats") return;
    const body = csBody;
    let host = body.querySelector(".hist-list");
    if (!host) {
      body.textContent = "";
      const search = el("input", "cfield hist-search");
      search.type = "search";
      search.placeholder = "Search chats";
      search.value = histQ;
      search.setAttribute("autocomplete", "off");
      search.setAttribute("enterkeyhint", "search");
      search.setAttribute("aria-label", "Search chats");
      search.addEventListener("input", () => { histQ = search.value; drawThreads(); });
      host = el("div", "hist-list");
      body.append(search, host);
    }
    host.textContent = "";
    const q = histQ.trim().toLowerCase();
    const hit = (t) => !q || (titleOf(t) + " " + lastOf(t) + " " + nameOf(t.agent)).toLowerCase().includes(q);
    // A chat nobody wrote in yet is left out (New chat covers it).
    const all = visibleThreads().filter((t) => (t.last || t.running) && hit(t)), list = all.filter((t) => !t.archived), arch = all.filter((t) => t.archived);
    if (!q) {
      const fresh = sheetRow("newrow");
      const pl = el("span", "ico"); pl.innerHTML = SVG.plus;
      fresh.append(pl, rowText("New chat", nameOf(curAgent())));
      fresh.onclick = () => { haptic("tick"); closeSheet(); newChat(true); };
      host.append(fresh);
    }
    if (!list.length && !arch.length) host.append(el("div", "cs-empty", q ? "No chats match" : "No chats yet"));
    // Only the rows that fill the first screen are built in the open frame (each is a swipe cell with gestures: 30 to 36 ms
    // for a long list, measured 2026-10-18); the rest follow in idle time, 6 at a time. A redraw cancels the pending ones.
    const gen = ++drawGen;
    const todo = list.map((t) => () => threadRow(t));
    if (arch.length) { todo.push(() => el("div", "cs-label", "Archived")); for (const t of arch) todo.push(() => threadRow(t)); }
    const tail = () => {
      if (q) return;
      const bin = sheetRow("binrow");
      const bi = el("span", "ico"); bi.innerHTML = ICON.trash;
      bin.append(bi, rowText("Recently deleted", "Kept for 30 days"));
      bin.onclick = () => { haptic("tick"); showTrashSheet(); };
      host.append(bin);
    };
    let i = 0;
    const step = (n) => { for (const end = Math.min(todo.length, i + n); i < end; i++) host.append(todo[i]()); };
    step(HIST_FIRST);
    if (i >= todo.length) { tail(); return; }
    const idle = window.requestIdleCallback ? (f) => requestIdleCallback(f, { timeout: 300 }) : (f) => setTimeout(f, 30);
    const more = () => {
      if (gen !== drawGen || csKind !== "chats") return;
      step(6);
      if (i >= todo.length) tail(); else idle(more);
    };
    idle(more);
  }


  async function showChatsSheet() {
    if (S.legacy) { showPlusMenu(); return; }
    histQ = "";
    openSheet("chats", "History", null, "full");
    drawThreads();
    try {
      const r = await jget("/api/threads");
      // The answer arrives while the sheet still rises: a second build of every row then cost a 40 ms frame (measured
      // 2026-10-18). An unchanged list is not drawn again, a changed one waits for the spring to rest.
      if (r && Array.isArray(r.threads) && JSON.stringify(r.threads) !== JSON.stringify(S.threads)) {
        S.threads = r.threads; sortThreads();
        setTimeout(() => { if (csKind === "chats") drawThreads(); later(renderChatbar); }, 420);
      }
    } catch (e) { /* the list we have is good enough */ }
  }

  // Deleted chats wait in the server's trash for 30 days (threads.mjs); a tap puts one back.
  async function showTrashSheet() {
    const body = openSheet("trash", "Recently deleted", null, "full");
    const note = el("div", "cs-empty", "Loading");
    body.append(note);
    let items = [];
    try { items = (await jget("/api/threads/trash")).threads || []; } catch (e) { note.textContent = "Could not load deleted chats"; return; }
    if (csKind !== "trash") return;
    note.textContent = items.length ? "" : "No deleted chats";
    note.hidden = !!items.length;
    if (items.length) body.append(el("div", "cs-note", "Tap a chat to put it back. Chats are removed for good after 30 days."));
    for (const it of items) {
      const t = it.thread;
      const row = sheetRow("trow-bin");
      row.append(logoEl(t.agent), rowText(titleOf(t), "Deleted " + (ago(it.deletedAt) === "now" ? "just now" : ago(it.deletedAt) + (/^\d/.test(ago(it.deletedAt)) ? " ago" : ""))));
      const tag = el("span", "sub tag", "Restore");
      row.append(tag);
      row.onclick = async () => {
        haptic("tick");
        row.disabled = true;
        const r = await call("POST", "/api/threads/" + encodeURIComponent(t.id) + "/restore", {});
        if (!r.ok) { row.disabled = false; toast("Could not restore the chat"); haptic("error"); return; }
        if (r.thread) { S.revived.add(t.id); upsertThread(r.thread); }
        row.remove();
        toast("Restored");
      };
      body.append(row);
    }
  }

  // ---------- row actions: swipe and long press (Agents page rows, the Chats sheet) ----------
  // Agents page rows sit on the pager's first page, where a swipe left must always page to Apps. So
  // there a row is dismissed by a swipe RIGHT (nothing to page to on that side): a red Delete tile
  // follows the row's left edge, past 40% of the width (tick) or a quick flick right deletes, with
  // an Undo toast; a left swipe is left to the pager (app.js pager drag skips only rightward drags
  // that start on a row). Chats sheet rows (no pager there) swipe left, iOS Mail style: Archive and
  // Delete tiles follow the right edge, a partial swipe leaves them open, past 55% Delete takes the
  // whole reveal and letting go deletes. A running chat only offers Delete, which asks first. A still
  // 480 ms hold opens a menu. Moves are transforms written by one rAF spring per moving row; tiles
  // exist only while a row is off its rest place, so a still list carries nothing extra.
  const ICON = {
    archive: '<svg viewBox="0 0 24 24"><rect x="3.5" y="4.5" width="17" height="4.5" rx="1.2"/><path d="M5.5 9v10h13V9M10 13h4"/></svg>',
    unarchive: '<svg viewBox="0 0 24 24"><rect x="3.5" y="4.5" width="17" height="4.5" rx="1.2"/><path d="M5.5 9v10h13V9M12 17v-5.5M9.5 14l2.5-2.5 2.5 2.5"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M4.5 7h15M9.5 7V4.8h5V7M6.5 7l1 12.2h9l1-12.2M10.2 10.5v5.5M13.8 10.5v5.5"/></svg>',
    open: '<svg viewBox="0 0 24 24"><path d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v7a2.5 2.5 0 0 1-2.5 2.5H11l-4 3.5V16h0.5"/></svg>',
    rename: '<svg viewBox="0 0 24 24"><path d="M4.5 19.5h4l10-10-4-4-10 10z"/></svg>',
    stop: '<svg viewBox="0 0 24 24"><rect x="6.5" y="6.5" width="11" height="11" rx="2"/></svg>',
    undo: '<svg viewBox="0 0 24 24"><path d="M9 14 4.5 9.5 9 5"/><path d="M4.5 9.5h10a5 5 0 0 1 0 10H11"/></svg>',
    settings: '<svg viewBox="0 0 24 24"><path d="M4.5 7.5h9M17.5 7.5h2M4.5 16.5h2M10.5 16.5h9"/><circle cx="15.5" cy="7.5" r="2"/><circle cx="8.5" cy="16.5" r="2"/></svg>',
  };
  let swOpen = null, swipedAt = 0, heldAt = 0;
  const swByCell = new WeakMap();

  function swipeCell(row, id, kind) {
    const cell = el("div", "sw-cell");
    cell.append(row);
    const c = { cell, row, id, kind, x: 0, raf: 0, armed: false, mix: 0, armT: 0, tiles: [], w: 0, aw: 0, gap: 0, openW: 0, gone: false };
    swByCell.set(cell, c);
    rowGestures(c);
    return c;
  }
  // Taps right after a swipe or a hold are not taps; a tap on an open row closes it.
  function rowBusy(c) {
    if (c.x) { if (Date.now() - swipedAt > 150) swClose(c); return true; }
    return Date.now() - swipedAt < 350 || Date.now() - heldAt < 700;
  }

  function tilesFor(c) {
    const t = thread(c.id);
    const out = [];
    if (t && !t.running) out.push(t.archived ? ["unarchive", "Unarchive"] : ["archive", "Archive"]);
    out.push(["del", "Delete"]);
    return out;
  }
  const rightSwipe = (c) => c.kind !== "sheet";     // Agents page rows dismiss to the right
  function swBegin(c) {
    c.cell.classList.add("swiping");
    c.cell.classList.toggle("right", rightSwipe(c));
    if (c.tiles.length) return;
    c.w = c.cell.offsetWidth;
    for (const [k, label] of rightSwipe(c) ? [["del", "Delete"]] : tilesFor(c)) {
      const b = el("button", "sw-tile " + k + (rightSwipe(c) ? " dl" : ""));
      b.type = "button";
      b.setAttribute("aria-label", label);
      const box = el("span", "sw-in"), ic = el("span", "sw-ic");
      ic.innerHTML = ICON[k === "del" ? "trash" : k];
      box.append(ic, el("span", "sw-l", label));
      b.append(box);
      b.onclick = (e) => { e.stopPropagation(); haptic("tick"); rowAct(c, k); };
      c.cell.append(b);
      c.tiles.push(b);
    }
    c.aw = c.tiles[0].firstChild.offsetWidth;
    c.gap = Math.round(c.aw * 8 / 74);
    c.openW = c.tiles.length * (c.aw + c.gap);
    c.tw = c.tiles[0].offsetWidth;
  }
  // Back at rest: the tiles go, the inline transform goes, the row is a plain row again.
  function swRest(c) {
    cancelAnimationFrame(c.raf); c.raf = 0;
    for (const b of c.tiles) b.remove();
    c.tiles = []; c.x = 0; c.armed = false; c.mix = 0;
    c.row.style.transform = "";
    c.cell.classList.remove("swiping", "right", "armed");
    if (swOpen === c) swOpen = null;
  }
  // Place the row at x (px, 0 or less) and the tiles after it. mix: how far the Delete tile has
  // grown over the whole reveal (0 to 1, eased over 140 ms when the full swipe arms or disarms).
  function swSet(c, x) {
    c.x = x;
    const r = Math.max(0, -x), n = c.tiles.length;
    c.row.style.transform = x ? "translate3d(" + x + "px,0,0)" : "";
    if (rightSwipe(c)) {            // one wide Delete tile whose right end follows the row's left edge
      if (c.tiles[0]) c.tiles[0].style.transform = "translate3d(" + Math.round((x - c.gap - c.tw) * 10) / 10 + "px,0,0)";
      return;
    }
    const want = c.armed ? 1 : 0;
    if (c.mix !== want) {
      const p = Math.min(1, (performance.now() - c.armT) / 140), e = 1 - (1 - p) * (1 - p);
      c.mix = c.armed ? Math.max(c.mix, e) : Math.min(c.mix, 1 - e);
      if (p >= 1) c.mix = want;
      if (c.mix !== want && !c.mixRaf) c.mixRaf = requestAnimationFrame(() => { c.mixRaf = 0; if (c.tiles.length) swSet(c, c.x); });
    }
    for (let i = 0; i < n; i++) {
      let L = c.w - r + c.gap + i * (c.aw + c.gap);
      if (i === n - 1 && c.mix) L += (c.w - r + c.gap - L) * c.mix;
      c.tiles[i].style.transform = "translate3d(" + Math.round(L * 10) / 10 + "px,0,0)";
    }
  }
  function swArm(c, on) {
    if (c.armed === on) return;
    c.armed = on;
    c.armT = performance.now();
    c.cell.classList.toggle("armed", on);
    haptic("tick");
  }
  // A spring from where the row is to `to` (px), starting at the finger's speed v (px per ms).
  function swTo(c, to, v, done) {
    cancelAnimationFrame(c.raf);
    if (motionOff()) { swSet(c, to); c.raf = 0; if (done) done(); else if (!to) swRest(c); return; }
    let x = c.x, vel = (v || 0) * 1000, last = 0;
    const k = 380, damp = 2 * Math.sqrt(k) * 0.92;
    const step = (t) => {
      const dt = last ? Math.min(0.032, (t - last) / 1000) : 1 / 120;
      last = t;
      vel += (-k * (x - to) - damp * vel) * dt;
      x += vel * dt;
      if (Math.abs(x - to) < 0.4 && Math.abs(vel) < 30) {
        c.raf = 0;
        swSet(c, to);
        if (done) done(); else if (!to) swRest(c);
        return;
      }
      swSet(c, x);
      c.raf = requestAnimationFrame(step);
    };
    c.raf = requestAnimationFrame(step);
  }
  function swClose(c, v) { if (!c) return; if (swOpen === c) swOpen = null; swArm(c, false); c.armed = false; swTo(c, 0, v); }

  // The row follows its finger through document listeners (capture phase) that exist only while
  // the finger is down: the pager captures the pointer once it moves, so the row's own element
  // would stop getting the moves.
  function rowGestures(c) {
    let g = null;
    const cell = c.cell;
    // A lift that never comes (2026-10-21): the page hidden under the finger, or the pointerup lost. The old
    // drop only cleared g on the next touch of this same row and left the row part way open with its tiles out;
    // now a new first finger anywhere, the page hiding or an app in front end it as cancelled (the row closes).
    const lost = (e) => { if (g && (!e || (e.isPrimary && e.pointerType !== "mouse"))) up({ pointerId: g.id }, true); };
    const hide = () => { if (document.hidden) lost(null); };
    const away = () => lost(null);
    const on = (yes) => {
      const f = yes ? "addEventListener" : "removeEventListener";
      document[f]("pointermove", move, true);
      document[f]("pointerup", upOk, true);
      document[f]("pointercancel", upCancel, true);
      document[f]("pointerdown", lost, true);
      document[f]("visibilitychange", hide);
      window[f]("phone-away", away);
    };
    cell.addEventListener("pointerdown", (e) => {
      // A new finger while an old gesture never got its pointerup: drop the old one.
      if (g && e.isPrimary && e.pointerId !== g.id) up({ pointerId: g.id }, true);
      if (g || !e.isPrimary || e.target.closest(".sw-tile") || c.gone) return;
      if (swOpen && swOpen !== c) swClose(swOpen);
      cancelAnimationFrame(c.raf); c.raf = 0;
      g = { id: e.pointerId, x0: e.clientX, y0: e.clientY, t0: performance.now(), base: c.x, axis: 0, tr: tracker(), held: false };
      g.hold = setTimeout(() => { if (g && !g.axis && !c.x) { g.held = true; rowMenu(c); } }, 480);
      on(true);
    });
    function move(e) {
      if (!g || e.pointerId !== g.id || g.held) return;
      const dx = e.clientX - g.x0, dy = e.clientY - g.y0;
      if (!g.axis) {
        if (Math.hypot(dx, dy) < 10) return;
        clearTimeout(g.hold);
        // Same rule as the Agents list's axis lock in app.js: more sideways than up or down is a swipe.
        g.axis = Math.abs(dx) > Math.abs(dy) ? 1 : 2;
        if (g.axis === 1 && rightSwipe(c) && dx < 0 && !c.x) g.axis = 3;   // a left swipe pages (the pager has it)
        if (g.axis !== 1) return;
        swBegin(c);
        g.slop = dx;
      }
      if (g.axis !== 1) return;
      let x = g.base + dx - g.slop;
      if (rightSwipe(c)) {
        if (x < 0) x = -rubber(-x, 30);
        g.tr.add(x);
        swArm(c, x > c.w * 0.4);
        swSet(c, x);
        return;
      }
      if (x > 0) x = rubber(x, 40);                                   // a little give to the right
      const far = c.w * 0.8;
      if (-x > far) x = -(far + rubber(-x - far, c.w * 0.2));        // and past most of the width
      g.tr.add(x);
      swArm(c, -x > c.w * 0.55);
      swSet(c, x);
    }
    const upOk = (e) => up(e, false), upCancel = (e) => up(e, true);
    const up = (e, cancelled) => {
      if (!g || e.pointerId !== g.id) return;
      on(false);
      clearTimeout(g.hold);
      const gg = g;
      g = null;
      if (gg.axis !== 1) {
        // The touch became a scroll (or was cancelled): a row stopped part way, or left open, closes.
        if ((gg.axis === 2 || cancelled) && c.x && !c.gone) swClose(c);
        return;
      }
      swipedAt = Date.now();
      const v = cancelled ? 0 : gg.tr.v();                              // px per ms, negative = left
      if (rightSwipe(c)) {
        if (!cancelled && (c.armed || (v > 0.7 && c.x > 60))) rowAct(c, "del", true);
        else swClose(c, v);
        return;
      }
      if (c.armed && !cancelled) { rowAct(c, "del", true); return; }
      const r = -c.x;
      if (!cancelled && (v < -0.3 || (r > c.openW * 0.35 && v < 0.3))) { swOpen = c; swTo(c, -c.openW, v, () => {}); }
      else swClose(c, v);
    };
  }
  // A touch anywhere else closes an open row (before that touch does anything else).
  document.addEventListener("pointerdown", (e) => {
    if (swOpen && !swOpen.cell.contains(e.target)) swClose(swOpen);
  }, true);

  // What a tile or a menu item does. full: the full swipe (the row is already on its way out).
  function rowAct(c, k, full) {
    const t = thread(c.id);
    if (!t) { swRest(c); return; }
    if (k === "del") {
      if (t.running) { if (full) swClose(c); askStopDelete(c); return; }
      deleteChat(c, false);
    } else if (k === "archive" || k === "unarchive") archiveChat(c, k === "archive");
  }

  // The row leaves: a swiped row slides out with the Delete tile over its place, a row that was
  // not swiped fades; then the rows below close the gap (only those on screen move).
  function dismiss(c) {
    if (!c || c.gone || !c.cell.isConnected) return;
    c.gone = true;
    if (swOpen === c) swOpen = null;
    const finish = () => collapse(c);
    if (c.x > 0) swTo(c, c.w + 40, 1.5, finish);
    else if (c.x) {
      if (!c.armed) { c.armed = true; c.armT = performance.now(); c.cell.classList.add("armed"); }
      swTo(c, -(c.w + 40), -1.5, finish);
    } else if (motionOff()) finish();
    else easeMove(c.cell, 150, (e) => { c.cell.style.opacity = String(1 - e); c.cell.style.transform = "scale(" + (1 - 0.04 * e) + ")"; }).onfinish = finish;
  }
  function collapse(c) {
    const cell = c.cell, list = cell.parentNode;
    if (!list) { swRest(c); return; }
    const gap = parseFloat(getComputedStyle(list).rowGap) || 0;
    const h = cell.offsetHeight + gap;
    const below = [], vh = window.innerHeight;
    for (let n = cell.nextElementSibling; n; n = n.nextElementSibling) { if (n.getBoundingClientRect().top > vh) break; below.push(n); }
    cell.remove();
    stop(cell, true);
    swRest(c);
    c.gone = false;
    if (motionOff()) return;
    for (const n of below) springMove(n, "pop", (e) => { n.style.transform = "translate3d(0," + Math.round(h * (1 - e) * 10) / 10 + "px,0)"; });
  }

  async function deleteChat(c, stopFirst) {
    const id = c.id;
    haptic(c.armed ? "click" : "tap");
    S.hidden.add(id);
    dismiss(c);
    const r = await call("DELETE", "/api/threads/" + encodeURIComponent(id) + (stopFirst ? "?stop=1" : ""));
    if (!r.ok) {
      S.hidden.delete(id);
      refreshAll();
      if (r.code === "running") { askStopDelete(c); return; }
      toast("Could not delete the chat"); haptic("error");
      return;
    }
    if (thread(id)) dropThread(id);                 // the thread-deleted event may come later
    showUndo("Chat deleted", async () => {
      haptic("tick");
      const x = await call("POST", "/api/threads/" + encodeURIComponent(id) + "/restore", {});
      if (!x.ok || !x.thread) { toast("Could not restore the chat"); haptic("error"); return; }
      S.revived.add(id);
      upsertThread(x.thread);
    });
  }

  async function archiveChat(c, on) {
    const id = c.id;
    haptic("tap");
    if (on && c.kind !== "sheet") { S.hidden.add(id); dismiss(c); }
    else swClose(c);
    const r = await call("PATCH", "/api/threads/" + encodeURIComponent(id), { archived: on });
    S.hidden.delete(id);
    if (!r.ok || !r.thread) { refreshAll(); toast(on ? "Could not archive the chat" : "Could not unarchive the chat"); haptic("error"); return; }
    if (!on) S.revived.add(id);
    upsertThread(r.thread);
    if (on) showUndo("Chat archived", async () => {
      haptic("tick");
      const x = await call("PATCH", "/api/threads/" + encodeURIComponent(id), { archived: false });
      if (x.ok && x.thread) { S.revived.add(id); upsertThread(x.thread); }
    });
  }

  // A running chat: stopping it comes first, so ask.
  function askStopDelete(c) {
    const t = thread(c.id);
    if (!t) return;
    const body = openSheet("ask", "Delete this chat?");
    body.append(el("div", "cs-note", nameOf(t.agent) + " is still working on it. Deleting stops the turn first."));
    const go = el("button", "st-btn danger big cs-ask", "Stop and delete");
    go.type = "button";
    go.onclick = () => { haptic("click"); closeSheet(); deleteChat(c, true); };
    const no = el("button", "st-btn big cs-ask", "Cancel");
    no.type = "button";
    no.onclick = () => { haptic("tick"); closeSheet(); };
    body.append(go, no);
  }

  function renameSheet(id) {
    const t = thread(id);
    if (!t) return;
    const inp = el("input", "cfield");
    const save = async () => {
      const v = inp.value.replace(/\s+/g, " ").trim().slice(0, 80);
      inp.blur();
      closeSheet();
      if (!v || v === t.title) return;
      const r = await call("PATCH", "/api/threads/" + encodeURIComponent(id), { title: v });
      if (!r.ok) { toast("Could not rename"); haptic("error"); }
      else if (r.thread) upsertThread(r.thread);
    };
    const body = openSheet("rename", "Rename chat", { label: "Save", fn: save });
    inp.type = "text";
    inp.value = titleOf(t);
    inp.maxLength = 80;
    inp.setAttribute("enterkeyhint", "done");
    inp.setAttribute("autocomplete", "off");
    inp.setAttribute("aria-label", "Chat title");
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); save(); } });
    body.append(inp);
    inp.focus(); raiseKeyboard();
    inp.select();
  }

  // Long press menu: the row lifts, the menu opens under it (over it near the bottom). Same look
  // as the app icon menu (.appmenu in style.css). The finger that opened it is still down: the
  // menu takes touches only after it lifts.
  let menuWrap = null;
  function closeRowMenu(instant) {
    const wrap = menuWrap;
    if (!wrap) return;
    menuWrap = null;
    const show = () => { if (wrap._row) wrap._row.style.visibility = ""; };
    const menu = wrap.querySelector(".appmenu"), ghost = wrap.querySelector(".row-ghost");
    if (instant === true || motionOff() || !menu) { show(); wrap.remove(); return; }
    if (ghost) {
      const base = ghost.style.transform.replace(/ scale\([^)]*\)/, "");
      easeMove(ghost, 120, (e) => { ghost.style.transform = base + " scale(" + (1.03 - 0.03 * e) + ")"; }).onfinish = () => { show(); ghost.remove(); };
    } else show();
    wrap.style.pointerEvents = "none";
    const base = menu.style.transform;
    easeMove(menu, 120, (e) => { menu.style.transform = base + " scale(" + (1 - 0.12 * e) + ")"; menu.style.opacity = String(1 - e); }).onfinish = () => wrap.remove();
    const sc = wrap.firstChild;
    easeMove(sc, 140, (e) => { sc.style.opacity = String(1 - e); });
  }
  function rowMenu(c) {
    const t = thread(c.id);
    if (!t) return;
    closeRowMenu(true);
    haptic("press");
    heldAt = Date.now();
    const wrap = el("div", "appmenu-wrap rowmenu");
    const scrim = el("div", "appmenu-scrim");
    const menu = el("div", "appmenu");
    const item = (label, ic, fn, cls) => {
      const b = el("button", "row am-row" + (cls ? " " + cls : ""));
      b.type = "button";
      const i = el("span", "am-ic");
      i.innerHTML = ICON[ic];
      b.append(el("span", "am-label", label), i);
      b.onclick = () => { haptic("tick"); closeRowMenu(); fn(); };
      menu.append(b);
    };
    item("Open", "open", () => openTranscript(t.id));
    item("Rename", "rename", () => renameSheet(t.id));
    if (t.running) item("Stop", "stop", () => stopThread(t.id));
    else item(t.archived ? "Unarchive" : "Archive", t.archived ? "unarchive" : "archive", () => archiveChat(c, !t.archived));
    item("Delete", "trash", () => rowAct(c, "del"), "danger");
    wrap.append(scrim, menu);
    let armedAt = Infinity;
    scrim.onpointerdown = (e) => { e.preventDefault(); if (performance.now() - armedAt < 300) return; haptic("tick"); closeRowMenu(); };
    wrap.style.pointerEvents = "none";
    const arm = () => setTimeout(() => { wrap.style.pointerEvents = ""; armedAt = performance.now(); }, 0);
    document.addEventListener("pointerup", arm, { once: true, capture: true });
    document.addEventListener("pointercancel", arm, { once: true, capture: true });
    // The page hidden under that finger sends no pointerup: the menu stayed up ignoring touches, and taps went to
    // the rows under it (2026-10-21). Arm it then too.
    const armLost = () => { if (menuWrap === wrap && armedAt === Infinity) arm(); };
    document.addEventListener("visibilitychange", armLost, { once: true });
    window.addEventListener("phone-away", armLost, { once: true });
    document.body.append(wrap);
    menuWrap = wrap;
    // The row itself shows above the scrim: a copy at its place grows a little (iOS lift).
    const r = c.row.getBoundingClientRect();
    const ghost = c.row.cloneNode(true);
    ghost.classList.add("row-ghost");
    ghost.classList.remove("sel");
    const gat = "translate3d(" + r.left + "px," + r.top + "px,0)";
    ghost.style.cssText = "position:fixed;left:0;top:0;margin:0;pointer-events:none;width:" + r.width + "px;height:" + r.height + "px;transform:" + gat;
    wrap.insertBefore(ghost, menu);
    wrap._row = c.row;
    c.row.style.visibility = "hidden";
    const W = window.innerWidth, H = window.innerHeight, mw = menu.offsetWidth, mh = menu.offsetHeight;
    const left = Math.max(16, Math.min(W - mw - 16, r.right - mw));
    const below = r.bottom + 8 + mh < H - 24;
    const top = below ? r.bottom + 8 : Math.max(16, r.top - 8 - mh);
    const at = "translate3d(" + left + "px," + top + "px,0)";
    menu.style.transform = at;
    menu.style.transformOrigin = (r.right - left - 24) + "px " + (below ? "0" : mh + "px");
    if (motionOff()) return;
    springMove(ghost, "pop", (e) => { ghost.style.transform = gat + " scale(" + (1 + 0.03 * e) + ")"; }).onfinish = () => { if (ghost.isConnected) ghost.style.transform = gat + " scale(1.03)"; };
    fadeWith(scrim, 0, 1, null);
    springMove(menu, "pop", (e) => {
      menu.style.opacity = String(Math.min(1, e * 1.6));
      menu.style.transform = at + " scale(" + (0.7 + 0.3 * e) + ")";
    }).onfinish = () => { if (menu.isConnected) { menu.style.transform = at; menu.style.opacity = ""; } };
  }

  // ----- undo toast -----
  let undoTimer = 0, undoCommit = null;
  function flushUndo() {
    clearTimeout(undoTimer);
    const c = undoCommit;
    undoCommit = null;
    $("undo-toast").classList.remove("show");
    if (c) c();
  }
  function showUndo(text, onUndo, onCommit) {
    if (undoCommit) flushUndo();
    setText($("undo-text"), text);
    const box = $("undo-toast");
    box.classList.add("show");
    undoCommit = onCommit;
    $("undo-btn").onclick = () => { clearTimeout(undoTimer); undoCommit = null; box.classList.remove("show"); onUndo(); };
    undoTimer = setTimeout(flushUndo, 4500);
  }

  // ---------- threads: load, upsert, activate ----------
  function sortThreads() { S.threads.sort((a, b) => (toMs(b.updatedAt) || 0) - (toMs(a.updatedAt) || 0)); }
  function upsertThread(t) {
    if (!t || !t.id) return;
    const i = S.threads.findIndex((x) => x.id === t.id);
    if (i >= 0) {
      S.threads[i] = { ...S.threads[i], ...t };
      if (!t.archived) delete S.threads[i].archived;   // the server leaves the flag out once unarchived
    } else S.threads.push(t);
    sortThreads();
    refreshAll();
  }
  function dropThread(id) {
    S.threads = S.threads.filter((t) => t.id !== id);
    delete S.msgs[id];
    delete S.queues[id];
    S.hidden.delete(id);
    if (S.active === id) {
      const next = visibleThreads()[0];
      S.active = next ? next.id : null;
      if (next) state.agent = next.agent;
      if (S.active) loadThread(S.active);
      if (view.open) { if (S.active) { view.tid = S.active; renderMessages(); } else closeTranscript(); }
    }
    refreshAll();
  }
  function refreshAll() {
    later(renderCard);
    later(renderChatbar);
    later(renderMode);
    later(renderHead);
    later(renderAgents);
    if (csKind === "chats") later(drawThreads);
  }

  function setActive(id, announce) {
    const t = thread(id);
    if (!t) return;
    S.active = id;
    state.agent = t.agent;
    S.dismissed = null;
    if (announce) call("POST", "/api/threads/" + encodeURIComponent(id) + "/active", {});
    const c = S.msgs[id];
    if (!c || c.partial) loadThread(id);
    if (view.open) { view.tid = id; renderMessages(); }
    refreshAll();
  }

  async function selectThread(id) {
    if (id !== S.active) setActive(id, true);
    closeSheet();
    openTranscript();
  }

  // Normalize what the server sends for one message.
  function normMsg(m, thr) {
    const r = { ...m, steps: (m.steps || []).map((s) => ({ kind: s.kind || "tool", ...s })) };
    if (typeof r.error === "string") r.error = r.error ? { text: r.error, code: guessCode(r.error) } : null;
    r.ts = r.ts || new Date().toISOString();
    r.startedAt = toMs(r.ts) || Date.now();
    r.text = r.text || "";
    if (r.role === "assistant" && r.ok == null && !r.endedAt && !(thr && thr.running)) r.ok = r.error ? false : true;
    return r;
  }
  function guessCode(text) {
    return /not logged in|\/login|log ?in|sign in|unauthori[sz]ed|\b401\b|auth|invalid credential/i.test(text) ? "auth" : null;
  }

  async function loadThread(id) {
    if (S.legacy) return loadLegacyHistory();
    try {
      const r = await jget("/api/threads/" + encodeURIComponent(id));
      const thr = r.thread || thread(id);
      if (r.thread) upsertThread(r.thread);
      const list = (r.messages || []).map((m) => normMsg(m, thr));
      const prev = S.msgs[id];
      S.msgs[id] = { list, partial: false };
      if (prev && !prev.partial && sig(prev) === sig(S.msgs[id])) S.msgs[id] = prev;     // nothing changed, keep nodes
      else if (view.open && view.tid === id) renderMessages();
      markUndone();
      later(renderCard);
    } catch (e) { /* offline: keep the cache */ }
  }
  const sig = (c) => {
    const l = c.list, last = l[l.length - 1];
    return l.length + ":" + (last ? (last.text || "").length + ":" + (last.steps || []).length + ":" + !!last.endedAt : "");
  };

  // ----- legacy server -----
  let legacyLive = null;
  function legacyThread(partial) {
    const t = thread("legacy") || { id: "legacy", agent: state.agent, title: "Chat", running: false, queued: 0, last: null };
    Object.assign(t, partial || {});
    if (!thread("legacy")) S.threads.push(t);
    S.active = "legacy";
    return t;
  }
  async function loadLegacy() {
    S.legacy = true;
    let cur = null;
    try { cur = (await api("/api/session")).current; } catch (e) { /* server not ready */ }
    const t = legacyThread({ agent: (cur && cur.agent) || state.agent, running: !!(cur && cur.running !== false && !cur.endedAt && cur.ok == null) });
    state.agent = t.agent;
    const c = cacheOf("legacy");
    c.list = [];
    c.partial = false;
    if (cur) {
      const start = toMs(cur.startedAt) || Date.now();
      const iso = new Date(start).toISOString();
      c.list.push({ id: "u_" + cur.id, thread: "legacy", turn: cur.id, role: "user", ts: iso, text: cur.prompt || "", startedAt: start });
      c.list.push(normMsg({
        id: "a_" + cur.id, thread: "legacy", turn: cur.id, role: "assistant", ts: iso, text: cur.text || "", steps: cur.steps || [],
        error: cur.error || null, ok: t.running ? null : cur.ok == null ? true : cur.ok, endedAt: cur.endedAt ? new Date(toMs(cur.endedAt)).toISOString() : null,
        snapshot: cur.snapshot || null,
      }, t));
      legacyLive = { user: c.list[0], asst: c.list[1] };
      c.legacyCard = true;
    }
    S.queues.legacy = ((cur && cur.queue) || []).slice();
    markUndone();
    refreshAll();
  }
  async function loadLegacyHistory() {
    try {
      const hist = await api("/api/history");
      const t = legacyThread();
      const c = cacheOf("legacy");
      const list = [];
      let n = 0;
      for (const h of hist || []) {
        const iso = h.ts || h.at || new Date(0).toISOString();
        if (h.role === "user") list.push({ id: "lu" + n++, thread: "legacy", role: "user", ts: iso, text: h.text || "", startedAt: toMs(iso) });
        else list.push(normMsg({ id: "la" + n++, thread: "legacy", role: "assistant", ts: iso, text: h.text || "", steps: h.tools || [], error: h.error || null, ok: true, endedAt: iso }, t));
      }
      // The running or last turn from the session call replaces the matching end of history.
      if (legacyLive) {
        const lastUser = [...list].reverse().find((m) => m.role === "user");
        if (!lastUser || lastUser.text !== legacyLive.user.text || t.running) {
          if (lastUser && lastUser.text === legacyLive.user.text) { /* same turn */ } else list.push(legacyLive.user, legacyLive.asst);
        } else {
          const i = list.lastIndexOf(lastUser);
          list.splice(i, list.length - i, legacyLive.user, legacyLive.asst);
        }
      }
      c.list = list;
      c.partial = false;
      if (view.open) renderMessages();
      later(renderCard);
    } catch (e) { /* keep what we have */ }
  }

  async function loadSession() {
    try {
      const r = await jget("/api/threads");
      S.legacy = false;
      S.threads = Array.isArray(r.threads) ? r.threads : [];
      sortThreads();
      S.active = r.active && thread(r.active) ? r.active : null;
      if (S.active) state.agent = thread(S.active).agent;
      S.ready = true;
      refreshAll();
      if (S.active) await loadThread(S.active);
    } catch (e) {
      if (e.status === 404 || e.status === 405) { await loadLegacy(); S.ready = true; }
      // any other failure: the server is not ready, the next reconnect tries again
    }
  }

  async function markUndone() {
    try {
      if (!S.undone) S.undone = (await api("/api/changes")).turns || [];
      for (const c of Object.values(S.msgs)) {
        for (const m of c.list) {
          if (m.snapshot && m.undone == null) {
            const t = S.undone.find((x) => x.id === m.snapshot.turn);
            if (t && t.undone) m.undone = true;
          }
        }
      }
      later(renderCard);
    } catch (e) { /* not critical */ }
  }

  // ---------- the home page: chat bar, composer mode ----------
  function renderChatbar() {
    const a = agentById(curAgent());
    const chip = $("model-chip"), eff = $("pick-effort");
    const showChip = !!(a && a.models && readyAgent(a)) && !S.legacy;      // nothing to pick for an agent not signed in
    chip.hidden = !showChip;
    if (showChip) setText($("model-chip-text"), modelLabel(curModel(a)) || "Default");
    // Effort only for an agent that has levels (board #112: "hide effort where the provider has none")
    const showEff = showChip && !!(a.efforts && a.efforts.length);
    eff.hidden = !showEff;
    if (showEff) setText($("pick-effort-v"), curEffort(a) || "Default");
    $("ag-pick").dataset.n = String(1 + (showChip ? 1 : 0) + (showEff ? 1 : 0));
  }

  function renderMode() {
    const steer = activeRunning();
    $("composer").classList.toggle("steer", steer);
    // The Agents page composer has no Stop of its own: Send steers while the chat runs and Stop is on that chat's
    // "Working now" card, which always shows for a running chat. The thread view has no card: its Send turns into Stop.
    const ph = steer ? "Steer " + nameOf(curAgent()).toLowerCase() + "…" : "Ask anything";
    if (prompt.placeholder !== ph) prompt.placeholder = ph;
    $("tr-send").hidden = steer;
    $("tr-stop").hidden = !steer;
    const ph2 = steer ? "Steer…" : "Reply";
    if (trInput.placeholder !== ph2) trInput.placeholder = ph2;
    d.syncTimer();
  }

  // ---------- the Agents page (far left page) ----------
  // Header (History, New chat), the hero card (the field, then Provider, Model and Effort: board #112), running turns
  // ("Working now"), the last three chats ("Recent", one card). Each action has one place on the page: New chat and
  // History in the header, the agent in Provider, Agent settings at the end of the Provider sheet, Undo last change
  // beside "Recent", a chat opens from its row (the one the composer continues is outlined).
  // One source of truth: S.threads and S.msgs, the same data as the Chats sheet and the thread
  // view. Rows are keyed by thread id and updated in place (setText only when a value changed),
  // all writes go through later() so a burst of events costs one frame. Timers and "when"
  // labels only tick while the page is on screen (d.onAgentsPage); agentsShown() catches up.
  const A = { run: new Map(), rec: new Map(), chipSig: "", rowSig: "", whenAt: 0, fetched: new Set() };

  function syncKids(parent, list) {
    let ref = parent.firstChild;
    for (const n of list) { if (n === ref) ref = ref.nextSibling; else parent.insertBefore(n, ref); }
    while (ref) { const nx = ref.nextSibling; parent.removeChild(ref); ref = nx; }
  }

  // Provider (board #112): the agent the next message goes to, one picker under the field. It opens the agent sheet
  // (showAgentSheet); with nothing signed in it says so and leads to Settings > Agents.
  function renderPick(cur) {
    const ready = state.agents.filter(readyAgent);
    const sig = ready.map((a) => a.id + ":" + a.name + ":" + (a.loggedIn === true ? "1" : "0") + (a.free ? "f" : "")).join(",") + "|" + cur + "|" + state.agents.length;
    if (sig === A.chipSig) return;
    A.chipSig = sig;
    const a = ready.find((x) => x.id === cur);
    const freeOnly = !!(a && a.free && a.loggedIn !== true);
    setText($("pick-agent-v"), a ? (freeOnly ? a.name + " · Free" : a.name) : ready.length ? "Choose" : "Sign in");
    $("pick-agent").classList.toggle("dim", !ready.length);
  }

  // The latest step of a running turn, one line: status, else tool, else what it is doing.
  function runningMsg(tid) {
    const m = findAsst(tid, null);
    return m && isRunningMsg(m) ? m : null;
  }
  function progressLine(m) {
    if (!m) return "Working";
    if (m.status) return m.status;
    const last = m.steps[m.steps.length - 1];
    if (m.phase === "text" && m.text) return "Writing";
    if (last && last.kind === "thinking") return "Thinking";
    if (last) return stepName(last.name) + (last.detail ? "  " + String(last.detail).replace(/\s+/g, " ") : "");
    return m.text ? "Writing" : "Starting";
  }

  function runRow(t) {
    let r = A.run.get(t.id);
    if (!r) {
      const id = t.id;
      // A live card: title and elapsed time, what the agent does right now (step or tool), and the
      // latest line it wrote. No spinner: it changes on events and the 1 s clock while it runs.
      const root = el("div", "ag-run");
      const main = el("button", "ag-run-main");
      main.type = "button";
      const logo = el("span", "logo");
      const txt = el("span", "txt"), l1 = el("span", "l1"), nm = el("span", "nm"), ln = el("span", "rl mono"), out = el("span", "ro");
      const tm = el("span", "tm mono");
      l1.append(nm, tm);
      txt.append(l1, ln, out);
      main.append(logo, txt);
      const stop = el("button", "ag-stop");
      stop.type = "button";
      stop.setAttribute("aria-label", "Stop");
      stop.append(el("i"));
      root.append(main, stop);
      const sw = swipeCell(root, id, "run");
      main.onclick = () => { if (rowBusy(sw)) return; haptic("tick"); openTranscript(id); };
      stop.onclick = () => { if (rowBusy(sw)) return; stopThread(id); };
      r = { id, root, sw, logo, nm, ln, out, tm, agent: null, start: 0 };
      A.run.set(id, r);
    }
    if (r.agent !== t.agent) { r.agent = t.agent; logoInto(r.logo, t.agent); }
    setText(r.nm, titleOf(t));
    return r.sw.cell;
  }

  // The latest thing a running agent wrote: its last non-empty paragraph, as one plain line.
  function outLine(m) {
    if (!m || !m.text) return "";
    const parts = m.text.split(/\n\s*\n/);
    for (let i = parts.length - 1; i >= 0; i--) { const t = plainLine(parts[i]); if (t) return t.slice(0, 200); }
    return "";
  }

  // One line of plain text for a list row: markdown marks and bullets removed.
  function plainLine(s) {
    return String(s).replace(/```[a-z]*/g, " ").replace(/^\s*(#{1,4}|[-*+>]|\d+[.)])\s+/gm, "").replace(/[*_`~]+/g, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim();
  }

  // The page's title is the app's name, "Agents" (#259; the voice assistant's own name is on the Name row below)
  { const h1 = $("ag-title"); if (h1) h1.textContent = "Agents"; }
  function homeRow(t) {
    let r = A.rec.get(t.id);
    if (!r) {
      const id = t.id;
      const root = el("button", "ag-row");
      root.type = "button";
      const logo = el("span", "logo");
      const txt = el("span", "txt"), l1 = el("span", "l1");
      const nm = el("span", "nm"), when = el("span", "when"), sub = el("span", "sub");
      l1.append(nm, when);
      txt.append(l1, sub);
      const badge = el("span", "tbadge");
      // a voice session's thread: a small mic on the logo (#122); the logo itself still names the agent
      const lw = el("span", "lw"), vb = el("span", "vbadge");
      vb.append(el("span", "micg"));
      vb.hidden = true;
      lw.append(logo, vb);
      root.append(lw, txt, badge);
      const sw = swipeCell(root, id, "rec");
      root.onclick = () => { if (rowBusy(sw)) return; haptic("tick"); openTranscript(id); };
      r = { id, root, sw, logo, nm, when, sub, badge, vb, agent: null };
      A.rec.set(id, r);
    }
    if (S.revived.delete(t.id)) fadeIn(r.sw.cell);
    if (r.agent !== t.agent) { r.agent = t.agent; logoInto(r.logo, t.agent); }
    setText(r.nm, titleOf(t));
    setText(r.when, ago(t.updatedAt || t.createdAt));
    const last = lastOf(t);
    setText(r.sub, last || (t.model ? modelLabel(t.model) : nameOf(t.agent)));
    r.badge.hidden = !t.queued;
    if (t.queued) setText(r.badge, String(t.queued));
    r.vb.hidden = t.via !== "voice";
    r.root.setAttribute("aria-label", (t.via === "voice" ? "Voice: " : "") + titleOf(t));
    r.root.classList.toggle("sel", t.id === S.active);
    return r.sw.cell;
  }
  // A row that came back (Undo, Restore, Unarchive) fades in where it lands.
  function fadeIn(cell) {
    if (motionOff()) return;
    springMove(cell, "pop", (e) => { cell.style.opacity = String(Math.min(1, e)); cell.style.transform = "scale(" + (0.96 + 0.04 * e) + ")"; });
  }

  const RECENT_N = 3;
  function renderAgents() {
    if (!hasPage) return;
    renderPick(curAgent());
    const list = visibleThreads();
    const running = list.filter((t) => t.running);
    // The page shows what runs now and the last three chats; the rest is in History (the Chats sheet).
    // A thread nobody wrote in yet (a fresh "New chat") is not worth a row. Nothing running shows nothing (no idle line).
    const recent = list.filter((t) => !t.running && t.last && !t.archived).slice(0, RECENT_N);
    const anyChat = list.some((t) => t.last);
    syncKids($("ag-active-list"), running.map(runRow));
    syncKids($("ag-recent-list"), recent.map(homeRow));
    $("ag-active").hidden = !running.length;
    $("ag-recent").hidden = !recent.length;
    // Clear signed-in vs free-only vs signed-out empty state (#39).
    const anyReady = state.agents.some(readyAgent);
    const anySignedIn = state.agents.some((a) => a.installed && a.loggedIn === true);
    const signedOut = S.ready && state.agents.length > 0 && !anyReady;
    const freeOnly = S.ready && state.agents.length > 0 && anyReady && !anySignedIn;
    $("ag-empty").dataset.kind = signedOut ? "signin" : freeOnly ? "free" : "none";
    $("ag-empty").hidden = !S.ready || !!running.length || (anyChat && !signedOut);
    const keep = new Set(list.map((t) => t.id));
    for (const k of [...A.run.keys()]) if (!keep.has(k) || !thread(k).running) A.run.delete(k);
    for (const k of [...A.rec.keys()]) if (!keep.has(k)) A.rec.delete(k);
    for (const k of [...A.fetched]) if (!thread(k) || !thread(k).running) A.fetched.delete(k);
    // New or removed rows on a page that is off screen: have the pager repaint it (warmPages).
    const sig = running.map((t) => t.id).join(",") + "|" + recent.map((t) => t.id).join(",") + "|" + A.chipSig;
    if (sig !== A.rowSig) { A.rowSig = sig; if (!d.onAgentsPage()) d.warmPages(); }
    liveRows();
  }

  // ---------- phone use (shell/agentuse.mjs): the run an agent is doing on the screen ----------
  // One card above "Working now": who drives, its last four steps with what each changed, Stop (always wins: the
  // same Stop as the pill on the cursor overlay) or Resume after the owner pressed Pause on the pill. A finished run stays
  // two minutes as a record of what was done, then goes.
  const U = { last: null, hideT: 0 };
  function renderUse(ev) {
    if (ev) U.last = ev;
    ev = U.last;
    const sec = $("ag-use"), card = $("ag-use-card");
    if (!sec || !card) return;
    clearTimeout(U.hideT);
    const live = ev && (ev.state === "running" || ev.state === "paused");
    const steps = (ev && ev.steps) || [];
    if (!ev || (!live && !steps.length)) { sec.hidden = true; return; }
    sec.hidden = false;
    card.dataset.state = ev.state;
    const who = ev.by || ev.title || "Agent";
    const head = live ? (ev.state === "paused" ? `${who} is paused` : `${who} is using the phone`)
      : ev.state === "stopped" ? `${who} stopped` : `${who} used the phone`;
    card.replaceChildren();
    const hd = el("div", "hd"), dot = el("span", "live"), nm = el("span", "who"), acts = el("div", "acts");
    nm.textContent = head;
    hd.append(dot, nm, acts);
    if (live) {
      // Resume is only on the pill of the cursor overlay (the owner's own finger there), never through the API.
      const stop = el("button", "stopu"); stop.type = "button"; stop.textContent = "Stop";
      // An answer at once, then the server's word: the card never waits on an event that may not come (owner 2026-11-08:
      // "Stop does nothing", four taps on a card whose run had already been stopped).
      stop.onclick = async () => {
        haptic("click");
        stop.disabled = true; stop.textContent = "Stopping…";
        await call("POST", "/api/agent-use/stop", { by: "owner" }).catch(() => null);
        refreshUse(true);
      };
      acts.append(stop);
    }
    const ol = el("ol");
    for (const s of steps.slice(-4)) {
      const li = el("li", "k-" + (s.kind || "act")), b = el("b");
      b.textContent = s.text.charAt(0).toUpperCase() + s.text.slice(1);
      li.append(b);
      if (s.changed) { const c = el("span"); c.textContent = s.changed; li.append(c); }
      ol.append(li);
    }
    card.append(hd, ol);
    if (!live) U.hideT = setTimeout(() => { $("ag-use").hidden = true; }, 120000);
    if (!d.onAgentsPage()) d.warmPages();
  }
  // The server's word on the run (GET /api/agent-use/state). The card follows events, and a missed one (a server or
  // phone-agentd restart, a dropped event stream) left a "using the phone" card with a live Stop after the run had ended
  // (2026-11-08). So it is read again: at load, when the Agents page comes into view, when the event stream comes back
  // and after a Stop. A live run is drawn; an ended one replaces a card that still says live (or always, with force),
  // and otherwise leaves the card as it is, so looking at the page does not bring back an old record.
  function refreshUse(force) {
    jget("/api/agent-use/state").then((s) => {
      if (!s || !s.ok) return;
      const live = s.state === "running" || s.state === "paused";
      const shownLive = U.last && (U.last.state === "running" || U.last.state === "paused");
      if (live || force || shownLive) renderUse({ ...s, type: "agent-use" });
    }).catch(() => {});
  }
  setTimeout(() => refreshUse(false), 1500);

  // Running rows: the step line (every event) and the clock (once a second, only on screen).
  function liveRows() {
    for (const r of A.run.values()) {
      const t = thread(r.id);
      if (!t) continue;
      const m = runningMsg(r.id);
      if (!m && !A.fetched.has(r.id)) { A.fetched.add(r.id); if (!S.legacy) loadThread(r.id); }     // turn began before this page loaded
      setText(r.ln, progressLine(m));
      const o = outLine(m);
      r.out.hidden = !o;
      setText(r.out, o);
      r.start = m ? m.startedAt : toMs(t.updatedAt) || Date.now();
    }
    if (d.onAgentsPage()) tickAgents(false);
  }
  function tickAgents(labels) {
    const now = Date.now();
    for (const r of A.run.values()) if (r.start) setText(r.tm, fmtTime(now - r.start));
    if (labels || now - A.whenAt > 20000) {
      A.whenAt = now;
      for (const [id, r] of A.rec) { const t = thread(id); if (t) setText(r.when, ago(t.updatedAt || t.createdAt)); }
    }
  }
  // The pager is bringing the Agents page into view: catch up on what was skipped off screen.
  // A "Working now" card is the page's own idea of a running chat: check it with the server when the page shows.
  function agentsShown() {
    renderAgents(); tickAgents(true); refreshUse(false);
    if (!S.legacy && S.threads.some((t) => t.running)) loadSession();
  }

  async function stopThread(tid) {
    haptic("click");
    const r = await call("POST", "/api/stop", S.legacy ? {} : { thread: tid });
    if (!r.ok) toast("Could not stop");
  }

  // ---------- last turn helpers (the home card is gone; the thread view shows turns) ----------
  function lastTurn() {
    const c = S.msgs[S.active];
    if (!c || !c.list.length) return null;
    let a = null, u = null;
    for (let i = c.list.length - 1; i >= 0; i--) {
      const m = c.list[i];
      if (!a && m.role === "assistant") a = m;
      if (m.role === "user") { u = m; break; }
    }
    if (!u) return null;
    // An assistant message that belongs to an earlier turn is not this turn's answer.
    if (a && a.turn && u.turn && a.turn !== u.turn) a = null;
    return { u, a };
  }
  const isRunningMsg = (m) => !!(m && m.role === "assistant" && m.ok == null && !m.endedAt);

  // The recent-chat card is gone from the home screen: sending opens the thread view. These
  // two keep their names because many event handlers still schedule them.
  function renderCard() { d.syncTimer(); }
  function renderCardQueue() { /* queued lines show in the thread view (renderQueued) */ }

  function tickTimer() {
    if (view.open) {
      for (const n of document.querySelectorAll("#tr-list .live .tm")) {
        const ms = Date.now() - Number(n.dataset.start);
        setText(n, fmtTime(ms));
      }
    }
    if (d.onAgentsPage()) tickAgents(false);
  }

  // "N files changed" line with Undo, for a finished turn that has a snapshot.
  const filesCount = (n) => n + (n === 1 ? " file" : " files");
  function changedCount(snap) {
    const c = (snap && snap.changes) || {};
    return (c.root || 0) + (c.home || 0);
  }
  function pathList(paths, total) {
    const shown = paths.slice(0, 8);
    const more = Math.max(total, paths.length) - shown.length;
    return shown.join("\n") + (more > 0 ? "\nand " + more + " more" : "");
  }
  // "Undo last change": the newest turn that changed files and is not undone yet.
  async function undoLast() {
    try {
      const r = await api("/api/changes");
      // files, or settings changed through the API (board #61)
      const files = (x) => (x.changes ? (x.changes.root || 0) + (x.changes.home || 0) : 0);
      // or apps it made or changed (board #75)
      const t = (r.turns || []).filter((x) => !x.undone && (files(x) > 0 || (x.settings || []).length || (x.apps || []).length)).pop();
      if (!t) { toast("Nothing to undo"); return; }
      d.confirmUndo(t.id, files(t), () => {
        for (const c of Object.values(S.msgs)) for (const m of c.list) if (m.snapshot && m.snapshot.turn === t.id) { m.undone = true; if (view.open) patchChg(m); }
        later(renderCard);
      }, t.settings, t.apps);
    } catch (e) { toast("Could not load changes"); }
  }

  // ---------- errors ----------
  async function copyText(t) {
    try { await navigator.clipboard.writeText(t); return true; } catch (e) { /* fall back */ }
    try {
      const ta = document.createElement("textarea");
      ta.value = t;
      ta.style.cssText = "position:fixed;opacity:0;left:-999px;top:0";
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (e) { return false; }
  }

  // Copy button on code blocks (markdown() puts a .cpy button in the bar of each <pre>; styles in style.css).
  {
    $("tr-list").addEventListener("click", async (ev) => {
      const b = ev.target.closest && ev.target.closest(".cpy");
      if (!b) return;
      const code = b.closest("pre").querySelector("code");
      const ok = await copyText(code ? code.textContent : "");
      haptic(ok ? "success" : "error");
      b.textContent = ok ? "Copied" : "Could not copy";
      setTimeout(() => { b.textContent = "Copy"; }, 1400);
    });
  }

  function errBlock(m, compact) {
    const e = m.error;
    const code = e.code || "";
    const stopped = code === "stopped";
    const box = el("div", "errb" + (stopped ? " stopped" : "") + (compact ? " compact" : ""));
    const title = ERR_TITLE[code];
    if (title) box.append(el("div", "et", title));
    const text = e.text && e.text !== title ? e.text : "";
    if (text) box.append(el("div", "ex", text));
    const acts = el("div", "eacts");
    const btn = (label, fn) => { const b = el("button", "ebtn", label); b.onclick = (ev) => { ev.stopPropagation(); haptic("tick"); fn(b); }; acts.append(b); return b; };
    let signInBtn = null;
    if (code === "auth" || code === "not-installed" || code === "quota") {
      signInBtn = btn(code === "not-installed" ? "Install" : "Sign in", () => { closeTranscript(); closeSheet(); d.settings().open("agents"); });
    }
    if (code === "quota") {
      // One-tap "Try <other free model>" right beside Sign in when another free model is available (#39 Decision 5).
      const tid = m.thread || S.active;
      const th = tid ? thread(tid) : activeThread();
      const agentId = (th && th.agent) || curAgent();
      const ag = agentById(agentId);
      const cur = (th && th.model) || (ag && (ag.model || ag.defaultModel)) || null;
      const addTryBtn = (alt) => {
        if (!alt || acts.querySelector(".ebtn-try-free")) return;
        const label = "Try " + (alt.name || String(alt.id).split("/").pop());
        const b = el("button", "ebtn ebtn-try-free", label);
        b.onclick = async (ev) => {
          ev.stopPropagation();
          haptic("tick");
          if (await saveModel(agentId, alt.id, undefined, tid)) {
            toast("Switched to " + (alt.name || alt.id));
            retry(m);
          }
        };
        if (signInBtn && signInBtn.parentNode === acts) signInBtn.after(b);
        else acts.prepend(b);
      };
      const cached = (S.modelsCache[agentId] && S.modelsCache[agentId].data && S.modelsCache[agentId].data.models) || (ag && ag.freeModels) || null;
      const altNow = pickOtherFreeModel(cached, cur);
      if (altNow) addTryBtn(altNow);
      else if (ag && ag.models && ag.free && ag.loggedIn !== true) {
        loadModels(agentId).then((data) => {
          const alt = pickOtherFreeModel(data && data.models, cur);
          if (alt) addTryBtn(alt);
        }).catch(() => {});
      }
      btn("Switch model", () => showModelSheet());
    }
    if (code !== "busy") btn("Retry", () => retry(m));
    if (!stopped) btn("Copy", async (b) => { const ok = await copyText((title ? title + ": " : "") + (e.text || "")); b.textContent = ok ? "Copied" : "Could not copy"; setTimeout(() => { b.textContent = "Copy"; }, 1400); });
    box.append(acts);
    return box;
  }

  async function retry(m) {
    if (activeRunning()) { toast("Wait for the running turn"); return; }
    const tid = m.thread || S.active;
    if (S.legacy) {
      const c = S.msgs[tid];
      const u = c && [...c.list].reverse().find((x) => x.role === "user");
      if (u) submit(u.text, true);
      return;
    }
    const r = await call("POST", "/api/retry", { thread: tid });
    if (!r.ok) { toast(r.error || "Could not retry"); haptic("error"); }
  }

  // ---------- the thread view (the transcript sheet) ----------
  const tsheet = $("transcript");
  const trList = $("tr-list");
  edgePull(trList);       // rubber band past the ends (#210)
  const view = { open: false, tid: null, pinned: true, vn: {}, sig: "", emptyEl: null, queuedEl: null };
  // Full bleed: the header and the composer float over the message list (style.css "agents full bleed").
  // The list pads itself by their heights, set here only when they change (no timers, no scroll listener).
  (function trEdges() {
    if (typeof ResizeObserver !== "function") return;
    const head = $("tr-head"), comp = $("tr-compose");
    const ro = new ResizeObserver(() => {
      const cs = getComputedStyle(comp);
      const b = comp.offsetHeight + (parseFloat(cs.marginBottom) || 0); // top edge of the composer box
      const t = head.offsetHeight;
      const st = tsheet.style;
      if (st.getPropertyValue("--tr-b") === b + "px" && st.getPropertyValue("--tr-t") === t + "px") return;
      st.setProperty("--tr-b", b + "px");
      st.setProperty("--tr-t", t + "px");
      if (view.pinned) trList.scrollTop = trList.scrollHeight;
    });
    ro.observe(head); ro.observe(comp); ro.observe(tsheet);
  })();

  async function openTranscript(tid) {
    const t0 = performance.now();
    haptic("tap");
    hidePopups();
    if (tid && tid !== S.active && thread(tid)) setActive(tid, true);
    view.tid = S.active;
    const was = tsheet.classList.contains("open");
    view.open = true;
    if (!was) {
      // Rises with the sheet spring from where it is (it may still be going away).
      const y0 = tsheet.classList.contains("leaving") ? now(tsheet).y : (tsheet.offsetHeight || window.innerHeight);
      tsheet.classList.remove("leaving");
      tsheet.classList.add("open");
      if (motionOff()) crossfade(tsheet, true);
      else glide(tsheet, [0, y0], [0, 0], 0, "sheet");
    }
    tsheet.setAttribute("aria-hidden", "false");
    later(() => fit(trInput));
    renderHead();
    renderMessages();
    renderMode();
    if (S.active) loadThread(S.active);
    else if (S.legacy) loadLegacyHistory();
    probe("tr-open", performance.now() - t0);
  }
  // v: finger speed (px/s) and y: where the sheet is, from a drag.
  function closeTranscript(v, y) {
    if (!view.open && !tsheet.classList.contains("open")) return false;
    view.open = false;
    probe("tr-close", 0);
    // The nodes were kept current while open (events patch them in place): remember that state.
    if (!pendingWrites.size && view.rc && S.msgs[view.tid] === view.rc) view.rsig = sig(view.rc);
    const y0 = typeof y === "number" ? y : now(tsheet).y;
    tsheet.style.transform = "";
    tsheet.classList.remove("open", "drag");
    tsheet.classList.add("leaving");
    tsheet.setAttribute("aria-hidden", "true");
    const fin = () => { if (!tsheet.classList.contains("open")) tsheet.classList.remove("leaving"); };
    const a = motionOff() ? crossfade(tsheet, false) : glide(tsheet, [0, y0], [0, tsheet.offsetHeight || window.innerHeight], typeof v === "number" ? v : 0, "sheet");
    if (a) a.onfinish = fin; else fin();
    if (document.activeElement === trInput || document.activeElement === $("tr-rename")) document.activeElement.blur();
    endRename(false);
    return true;
  }
  // The whole header drags, its buttons too: a tap still clicks them, a drag never does (the
  // header takes the pointer once it moves). Only the rename field keeps its own touches.
  sheetDrag($("tr-head"), tsheet, null, closeTranscript, (e) => !e.target.closest("input"));

  function renderHead() {
    if (!view.open) return;
    const t = thread(view.tid);
    const id = t ? t.agent : state.agent;
    const host = $("tr-logo");
    if (host.dataset.agent !== id) { host.dataset.agent = id; logoInto(host, id); }
    setText($("tr-title"), S.legacy ? "Chat" : titleOf(t));
    $("tr-title").disabled = S.legacy || !t;
    const a = agentById(id);
    const chip = $("tr-chip");
    const show = !!(a && a.models) && !S.legacy;
    chip.hidden = !show;
    if (show) {
      const e = t && t.effort || (a && a.effort);
      const freeTag = a.free && a.loggedIn !== true ? " · Free" : "";
      const txt = !readyAgent(a) ? "Not signed in" : (modelLabel((t && t.model) || a.model || a.defaultModel) || "Default") + (e ? " · " + e : "") + freeTag;
      setText($("tr-chip-text"), txt);
    }
    $("tr-list-btn").hidden = S.legacy;
  }

  // Rename: tap the title, edit in place, Enter or leaving the field saves.
  let renaming = false;
  function startRename() {
    const t = thread(view.tid);
    if (!t || S.legacy || renaming) return;
    haptic("tap");
    renaming = true;
    const inp = $("tr-rename");
    inp.value = t.title || "";
    inp.hidden = false;
    $("tr-title").hidden = true;
    inp.focus(); raiseKeyboard();
    inp.select();
  }
  async function endRename(save) {
    if (!renaming) return;
    renaming = false;
    const inp = $("tr-rename");
    const v = inp.value.trim().slice(0, 80);
    inp.hidden = true;
    $("tr-title").hidden = false;
    const t = thread(view.tid);
    if (save && t && v && v !== t.title) {
      const prev = t.title;
      t.title = v;
      renderHead();
      const r = await call("PATCH", "/api/threads/" + encodeURIComponent(t.id), { title: v });
      if (!r.ok) { t.title = prev; renderHead(); toast("Could not rename"); haptic("error"); }
      else if (r.thread) upsertThread(r.thread);
    }
  }
  $("tr-title").onclick = startRename;
  $("tr-rename").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); $("tr-rename").blur(); }
    if (e.key === "Escape") { renaming && ($("tr-rename").value = ""); $("tr-rename").blur(); }
  });
  $("tr-rename").addEventListener("blur", () => endRename(true));
  $("tr-chip").onclick = () => { haptic("tap"); showModelSheet(); };
  $("tr-list-btn").onclick = () => { haptic("tap"); showChatsSheet(); };

  // Steps look like the CLI: "● Bash  npm test". Collapsed after 3, thinking is dim.
  // The tool's name in words: "phone_list_apps" and "mcp__phone__list_apps" read "List apps", "bash" reads "Bash".
  function stepName(name) {
    const w = String(name || "step").replace(/^mcp__[^_]+__/, "").replace(/^phone[_-]/, "").replace(/[_-]+/g, " ").trim() || "step";
    return w[0].toUpperCase() + w.slice(1);
  }
  const STEP_SHOW = 3;
  function stepLine(s, live) {
    const li = el("div", "step " + (s.kind || "tool") + (live ? " live-step" : ""));
    li.append(el("i", "bul"));
    if (s.kind === "thinking") {
      li.append(el("span", "nm", "Thinking"));
      if (s.detail) {
        const full = el("div", "think", s.detail);
        full.hidden = true;
        li.classList.add("tap");
        li.onclick = () => { full.hidden = !full.hidden; };
        const wrap = el("div", "step-wrap");
        wrap.append(li, full);
        return wrap;
      }
      return li;
    }
    if (s.kind !== "status") li.append(el("span", "nm", stepName(s.name)));
    if (s.detail) li.append(el("span", "dt", s.detail));
    li.onclick = () => li.classList.toggle("wrap");
    return li;
  }

  function buildSteps(m, n) {
    const box = n.stepsEl;
    box.textContent = "";
    const steps = m.steps;
    box.hidden = !steps.length;
    if (!steps.length) return;
    const running = isRunningMsg(m);
    const open = n.stepsOpen;
    let from = 0, to = steps.length;
    if (!open && steps.length > STEP_SHOW) {
      if (running) from = steps.length - STEP_SHOW; else to = STEP_SHOW;
    }
    const more = steps.length - (to - from);
    if (more > 0 && running && !open) box.append(moreBtn(m, n, more + " earlier steps"));
    for (let i = from; i < to; i++) box.append(stepLine(steps[i], running && i === steps.length - 1));
    if (more > 0 && !running && !open) box.append(moreBtn(m, n, more + " more steps"));
  }
  function moreBtn(m, n, label) {
    const b = el("button", "stepmore", label);
    b.onclick = () => { haptic("tick"); n.stepsOpen = true; buildSteps(m, n); };
    return b;
  }

  function buildLive(m, n) {
    const box = n.liveEl;
    const run = isRunningMsg(m) && !!thread(m.thread) && thread(m.thread).running;
    box.hidden = !run;
    if (!run) { box.textContent = ""; return; }
    let label = m.status || (m.steps.length || m.text ? "Working" : "Thinking");
    if (!box.firstChild) {
      const stop = el("button", "lstop", "Stop");
      stop.type = "button";
      stop.onclick = () => stopTurn();
      box.append(el("i", "bul"), el("span", "lt"), el("span", "tm mono"), stop);
    }
    setText(box.children[1], label);
    box.children[2].dataset.start = String(m.startedAt);
    setText(box.children[2], fmtTime(Date.now() - m.startedAt));
  }

  function buildErr(m, n) {
    n.errEl.textContent = "";
    n.errEl.hidden = !m.error;
    if (m.error) n.errEl.append(errBlock(m));
  }

  function buildMdOnce(m, n) {
    n.tail = null;
    n.mdCut = 0; n.mdSrc = ""; n.mdKeep = 0;
    n.mdEl.hidden = !m.text;
    n.mdEl.innerHTML = m.text ? markdown(m.text) : "";
  }
  // A streaming render: the settled blocks stay (settledCut), the open ones are rebuilt. n.mdKeep counts the settled
  // child nodes, n.mdSrc is the text they show. Anything but text added at the end gets a whole render.
  function buildMdLive(m, n) {
    const text = m.text || "";
    if (n.tail) { n.tail.remove(); n.tail = null; }
    const el_ = n.mdEl;
    // the settled part still shows the start of the text: keep it; else start over
    if (!(n.mdKeep && text.startsWith(n.mdSrc) && el_.childNodes.length >= n.mdKeep)) { n.mdCut = 0; n.mdSrc = ""; n.mdKeep = 0; el_.textContent = ""; }
    while (el_.childNodes.length > n.mdKeep) el_.lastChild.remove();
    const cut = settledCut(text, n.mdCut || 0);
    if (cut > (n.mdCut || 0)) {
      el_.insertAdjacentHTML("beforeend", markdown(text.slice(n.mdCut || 0, cut)));
      n.mdCut = cut; n.mdSrc = text.slice(0, cut); n.mdKeep = el_.childNodes.length;
    }
    if (text.length > cut) el_.insertAdjacentHTML("beforeend", markdown(text.slice(cut)));
    el_.hidden = !text;
  }

  // ---------- wrap-up line (#88)
  // The foot of a finished turn: Done (a check) or Stopped with why, how many steps it took and what changed. Only the
  // newest turn of a thread carries the Done/Stopped mark (older turns keep the plain "N files changed" row).
  function wrapUp(m, latest, what) {
    const ended = !!m.endedAt || m.ok === true || m.ok === false;
    if (!ended) return null;
    const steps = (m.steps || []).length;
    const stepTxt = steps ? steps + (steps === 1 ? " step" : " steps") : "";
    let kind = "", label = "";
    if (latest) {
      const err = m.error && String(m.error.text || "").replace(/\s+/g, " ").trim();
      if (m.error && m.error.code === "stopped") { kind = "stop"; label = "Stopped"; }
      else if (m.ok === false || err) {
        const why = (err || "it did not finish").replace(/^(error|stopped)\s*[:\-]\s*/i, "").replace(/[.!]+$/, "");
        kind = "stop"; label = "Stopped: " + (why.length > 60 ? why.slice(0, 59).replace(/\s+\S*$/, "") + "…" : why);
      } else { kind = "ok"; label = "Done"; }
    }
    const parts = [label, kind ? stepTxt : "", what ? what + " changed" : ""].filter(Boolean);
    return parts.length ? { kind, label, parts } : null;
  }
  // ---------- end wrap-up

  function isLatestAsst(m) {
    const c = S.msgs[m.thread];
    if (!c || !c.list) return false;
    for (let i = c.list.length - 1; i >= 0; i--) if (c.list[i].role === "assistant") return c.list[i] === m;
    return false;
  }

  function patchChg(m) {
    const n = view.vn[m.id];
    if (!n) return;
    const snap = m.snapshot, cnt = changedCount(snap), sets = (snap && snap.settings) || [], apps = (snap && snap.apps) || [];
    n.chgEl.textContent = "";
    // "3 files changed", "1 setting changed", "3 files, 1 setting, 1 app changed" (settings: board #61, apps: #75)
    const changed = !!(snap && (cnt > 0 || sets.length || apps.length));
    const what = changed ? [cnt > 0 ? filesCount(cnt) : "", sets.length ? sets.length + (sets.length === 1 ? " setting" : " settings") : "",
      apps.length ? apps.length + (apps.length === 1 ? " app" : " apps") : ""].filter(Boolean).join(", ") : "";
    const w = isRunningMsg(m) ? null : wrapUp(m, isLatestAsst(m), what);
    n.chgEl.hidden = !w;
    n.chgEl.classList.toggle("wrap", !!(w && w.kind));
    n.chgEl.classList.toggle("ok", !!(w && w.kind === "ok"));
    n.chgEl.classList.toggle("stop", !!(w && w.kind === "stop"));
    if (!w) return;
    const b = el("span", "cl");
    const txt = (s) => s.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch]);
    const head = w.kind ? '<b class="fin">' + txt(w.label) + "</b>" : "";
    const rest = w.parts.slice(w.kind ? 1 : 0).map(txt);
    if (m.undone && what) rest[rest.length - 1] = "<s>" + txt(what + " changed") + "</s> Undone";
    b.innerHTML = head + (head && rest.length ? '<span class="dot"> · </span>' : "") + rest.join('<span class="dot"> · </span>');
    n.chgEl.append(b);
    if (!changed) return;
    if (!m.undone) {
      const u = el("button", "ebtn", "Undo");
      u.onclick = () => d.confirmUndo(snap.turn, cnt, () => { m.undone = true; patchChg(m); later(renderCard); }, sets, apps);
      n.chgEl.append(u);
    }
  }

  function buildMsg(m, animate) {
    if (m.role === "user") {
      const u = el("div", "u" + (animate ? " in" : ""));
      const said = voiceWords(m.text) || (m.via === "voice" ? m.text : "");
      if (said) {   // what the owner said, not the wrapper; the mic mark as in Recent (#122)
        u.classList.add("voice");
        const tag = el("span", "vtag");
        tag.append(el("span", "micg"), el("span", "", "Said"));
        u.append(tag, el("span", "", said));
      }
      else u.textContent = m.text;
      return u;
    }
    const root_ = el("div", "am" + (animate ? " in" : ""));
    const n = {
      root: root_, stepsEl: el("div", "steps-g"), liveEl: el("div", "live"), mdEl: el("div", "md amd"),
      errEl: el("div", "err-wrap"), chgEl: el("div", "chgl"), tail: null, mdTimer: 0, stepsOpen: false,
    };
    root_.append(n.stepsEl, n.liveEl, n.mdEl, n.errEl, n.chgEl);
    view.vn[m.id] = n;
    buildSteps(m, n);
    buildLive(m, n);
    buildMdOnce(m, n);
    buildErr(m, n);
    patchChg(m);
    return root_;
  }

  const scrollEnd = () => { if (!view.touching) trList.scrollTop = trList.scrollHeight; };
  // Auto-scroll never fights the finger: while a finger is on the list (or it still coasts from a
  // flick) new text only grows the list; following the end resumes when the list rests at the end.
  function stick() {
    if (view.pinned && !view.touching) later(scrollEnd);
    else if (!view.pinned) $("tr-new").hidden = false;
  }
  trList.addEventListener("touchstart", () => { view.touching = true; }, { passive: true });
  const untouch = () => {
    view.touching = false;
    if (view.pinned) later(scrollEnd);
  };
  trList.addEventListener("touchend", untouch, { passive: true });
  trList.addEventListener("touchcancel", untouch, { passive: true });
  // No touchend comes when the page hides under the finger: the thread then stopped following new text until the
  // list was touched again (2026-10-21).
  document.addEventListener("visibilitychange", () => { if (document.hidden && view.touching) untouch(); });
  trList.addEventListener("scroll", () => {
    view.pinned = trList.scrollHeight - trList.scrollTop - trList.clientHeight < 80;
    if (view.pinned) $("tr-new").hidden = true;
  }, { passive: true });
  $("tr-new").onclick = () => { haptic("tick"); view.pinned = true; $("tr-new").hidden = true; trList.scrollTo({ top: trList.scrollHeight, behavior: "smooth" }); };

  function renderMessages() {
    if (!view.open) return;
    // Reopening the thread that is already built, with nothing new: keep its nodes (a long thread
    // costs tens of ms of markdown on the phone, which delayed the sheet's first frame).
    const c0 = S.msgs[view.tid];
    if (c0 && c0.list.length && view.rc === c0 && view.rtid === view.tid && view.rsig === sig(c0) && trList.firstChild) {
      renderQueued();
      view.pinned = true;
      $("tr-new").hidden = true;
      later(scrollEnd);
      return;
    }
    for (const n of Object.values(view.vn)) clearTimeout(n.mdTimer);
    view.vn = {};
    trList.textContent = "";
    const c = S.msgs[view.tid];
    const frag = document.createDocumentFragment();
    view.emptyEl = null;
    if (!c || !c.list.length) {
      view.emptyEl = el("div", "empty", c && !c.partial ? "No messages yet" : S.legacy || !view.tid ? "No messages yet" : "Loading");
      frag.append(view.emptyEl);
    } else for (const m of c.list) frag.append(buildMsg(m, false));
    view.queuedEl = el("div", "tr-queued");
    frag.append(view.queuedEl);
    trList.append(frag);
    renderQueued();
    view.sig = c ? sig(c) : "";
    view.rc = c; view.rtid = view.tid; view.rsig = view.sig;
    view.pinned = true;
    $("tr-new").hidden = true;
    later(scrollEnd);
  }
  function renderQueued() {
    if (!view.queuedEl) return;
    view.queuedEl.textContent = "";
    for (const t of S.queues[view.tid] || []) {
      const q = el("div", "u queued");
      q.append(el("span", "", t), el("span", "qtag", "queued"));
      view.queuedEl.append(q);
    }
  }
  function appendNode(node) {
    if (view.emptyEl) { view.emptyEl.remove(); view.emptyEl = null; }
    trList.insertBefore(node, view.queuedEl);
    stick();
  }

  // ---------- composer ----------
  prompt.value = store("draft") || "";
  trInput.value = prompt.value;
  // Both composers are textareas that grow up to 5 lines (the CSS max-height), then scroll.
  const fit = (t) => {
    t.style.height = "auto";
    t.style.height = t.value && t.scrollHeight ? t.scrollHeight + "px" : "";
  };
  const fitAll = () => { fit(prompt); fit(trInput); };
  const syncDraft = (from, to) => { to.value = from.value; store("draft", from.value); fitAll(); };
  prompt.addEventListener("input", () => syncDraft(prompt, trInput));
  trInput.addEventListener("input", () => syncDraft(trInput, prompt));
  // Focusing a message box starts the agent's warm server (OpenCode: 3 s less per answer, #247); at most once a minute.
  let warmAt = 0;
  const warmAgent = () => { const now = Date.now(); if (now - warmAt < 60000) return; warmAt = now; fetch("/api/agents/warm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: curAgent() }) }).catch(() => {}); };
  prompt.addEventListener("focus", warmAgent);
  trInput.addEventListener("focus", warmAgent);
  later(fitAll);

  // Idle mode asks a new question, steer mode talks to the running agent.
  // from: "widget" for the Agents page's own composer. A task typed there is a new task: it gets its own thread (and so
  // its own agent session) unless the active thread is still empty; replies typed inside an open thread continue it,
  // and anything typed while a turn runs steers that turn. Before 11-07 the widget sent into the last active thread,
  // so a week of unrelated tasks piled into one session (115k tokens, 13 s per step; issue #1040).
  let submitting = false;
  async function submit(text, retrying, from) {
    text = (text || "").trim();
    if (!text) return;
    if (submitting && retrying) return;
    submitting = true;
    const steer = activeRunning() && !retrying;
    haptic("click");
    if (!retrying) { prompt.value = ""; trInput.value = ""; store("draft", ""); fitAll(); }
    try {
      if (from === "widget" && !steer && !S.legacy) {
        const a = activeThread();
        const used = a && (a.last || a.running || (S.msgs[a.id] && S.msgs[a.id].list.length));
        if (used || (a && a.agent !== curAgent())) {
          const r = await call("POST", "/api/threads", { agent: curAgent() }).catch(() => null);
          if (r && r.ok && r.thread) { upsertThread(r.thread); S.msgs[r.thread.id] = { list: [], partial: false }; setActive(r.thread.id, false); }
        }
      }
      if (!view.open) { prompt.blur(); openTranscript(); }      // the widget sends into the full thread view
      const t = activeThread();
      if (steer) {
        const r = await call("POST", "/api/steer", { text, thread: t && !S.legacy ? t.id : undefined });
        if (!r.ok) throw new Error(r.error || "steer failed");
        return;
      }
      const body = S.legacy
        ? { agent: state.agent, prompt: text, fresh: !!state.fresh }
        : { prompt: text, thread: t ? t.id : undefined, agent: curAgent() };
      const r = await call("POST", "/api/chat", body);
      if (!r.ok) throw new Error(r.error || "chat failed");
      state.fresh = false;
      if (r.thread && typeof r.thread === "object") upsertThread(r.thread);
      const tid = S.legacy ? "legacy" : idOf(r.thread) || (t && t.id);
      if (S.legacy) legacyThread({ agent: state.agent });
      if (tid && tid !== S.active && !S.legacy && thread(tid)) setActive(tid, false);
      if (r.queued) {
        S.lastQueuedAt = Date.now();
        (S.queues[tid] || (S.queues[tid] = [])).push(text);
        toast("Queued, it runs after the current turn");
        later(renderCardQueue);
        if (view.open) renderQueued();
        return;
      }
      const turnId = idOf(r.turn) || (S.legacy ? r.id : null);
      if (turnId) startTurn({ id: turnId, thread: tid, agent: curAgent(), prompt: text, startedAt: Date.now() });
    } catch (e) {
      if (!retrying) { prompt.value = text; trInput.value = text; store("draft", text); fitAll(); }
      haptic("error");
      toast(steer ? "Could not send steer" : e.message && e.message !== "chat failed" && !/^Could not/.test(e.message) ? e.message : "Could not reach the agent");
    } finally {
      submitting = false;
    }
  }

  let stopping = false;
  async function stopTurn() {
    if (stopping) return;
    stopping = true;
    haptic("click");
    const btn = $("tr-stop");
    const prev = btn ? btn.textContent : "";
    if (btn) { btn.disabled = true; btn.textContent = "Stopping…"; }
    const t = activeThread();
    try {
      const r = await call("POST", "/api/stop", t && !S.legacy ? { thread: t.id } : {});
      if (!r.ok) {
        // Turn may have already ended while an event was missed: reconcile state instead of leaving Stop stuck.
        loadSession();
        if (t && !S.legacy) loadThread(t.id);
        toast(r.error || "Already stopped");
      }
    } finally {
      stopping = false;
      if (btn) { btn.disabled = false; if (prev) btn.textContent = prev; }
    }
  }

  async function newChat(focus, agentId) {
    if (agentId && agentId !== curAgent()) { state.agent = agentId; api("/api/agent", { id: agentId }).catch(() => {}); }
    if (S.legacy) {
      if (anyRunning()) stopTurn();
      state.fresh = true;
      S.msgs.legacy = { list: [], partial: false };
      legacyLive = null;
      legacyThread({ agent: state.agent, running: false, last: null });
      refreshAll();
      if (view.open) renderMessages();
      toast("Next message starts a new chat");
      return;
    }
    const t = activeThread();
    const empty = t && !t.last && !t.running && !(S.msgs[t.id] && S.msgs[t.id].list.length);
    const want = agentId || curAgent();
    if (!empty || t.agent !== want) {
      const r = await call("POST", "/api/threads", { agent: want });
      if (!r.ok || !r.thread) { toast("Could not start a new chat"); haptic("error"); return; }
      upsertThread(r.thread);
      S.msgs[r.thread.id] = { list: [], partial: false };
      setActive(r.thread.id, true);
      if (empty) call("DELETE", "/api/threads/" + encodeURIComponent(t.id));      // do not leave an empty chat behind
    }
    if (view.open) renderMessages();
    if (focus && !view.open) { prompt.focus(); raiseKeyboard(); }
  }

  // ---------- dictation: mic buttons next to both inputs (offline whisper.cpp, docs/VOICE.md) ----------
  // Tap to listen (the button turns accent colored and a notification shows the mic is open), stop on
  // silence or by tapping again. Partial text appears in the field while speaking; nothing is sent.
  const dict = { on: false, base: "", field: null, mics: [] };
  function addMic(field, before) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "round-ghost mic"; b.hidden = true; b.setAttribute("aria-label", "Dictate");
    b.innerHTML = '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>';
    b._field = field;
    b.onclick = () => toggleDictation(field);
    if (!before.parentNode) return;       // the page's composer on the home screen (a stand-in)
    before.parentNode.insertBefore(b, before);
    dict.mics.push(b);
  }
  function micState(on, field) {
    dict.on = on;
    for (const b of dict.mics) {
      const mine = on && b._field === field;
      b.style.background = mine ? "var(--accent)" : "";
      const svg = b.querySelector("svg"); if (svg) svg.style.stroke = mine ? "var(--accent-text)" : "";
      b.setAttribute("aria-pressed", mine ? "true" : "false");
    }
  }
  function putDictated(text) {
    const f = dict.field; if (!f) return;
    f.value = dict.base + (dict.base && text && !/\s$/.test(dict.base) ? " " : "") + text;
    syncDraft(f, f === prompt ? trInput : prompt);
  }
  async function toggleDictation(field) {
    haptic("tap");
    if (dict.on) { await call("POST", "/api/dictation/stop", {}); return; }
    dict.field = field; dict.base = field.value;
    micState(true, field);
    const r = await call("POST", "/api/dictation/start", { client: "agents" });
    if (!r.ok) { micState(false); toast(r.error || "Could not start voice typing"); haptic("error"); }
  }
  function onDictationEvent(ev) {
    if (ev.client !== "agents") return;
    if (ev.text && dict.field) putDictated(ev.text);
    if (ev.state === "idle") {
      micState(false);
      if (ev.error) { toast(ev.error); haptic("error"); }
      else if (ev.final && !ev.text) toast("Did not catch that");
    }
  }
  addMic(prompt, $("send-btn"));
  addMic(trInput, $("tr-send"));
  call("GET", "/api/dictation").then((r) => { if (r.available) for (const b of dict.mics) b.hidden = false; });

  $("composer").addEventListener("submit", (e) => { e.preventDefault(); submit(prompt.value, false, "widget"); });
  // Enter sends (as before, the touch keyboard's key says "send"); Shift+Enter on a hardware keyboard adds a line.
  prompt.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(prompt.value, false, "widget"); } });
  $("tr-compose").addEventListener("submit", (e) => { e.preventDefault(); submit(trInput.value); });
  trInput.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(trInput.value); } });
  // Buttons next to a field must not steal its focus: a blur hides the keyboard, the layout jumps
  // and the tap lands on the wrong thing (Send did nothing while the keyboard was up).
  for (const id of ["composer", "tr-compose"]) $(id).addEventListener("mousedown", (e) => { if (e.target.closest("button") && !e.target.closest("input")) e.preventDefault(); });
  $("tr-stop").onclick = stopTurn;
  $("model-chip").onclick = () => { haptic("tap"); showModelSheet(); };
  $("pick-agent").onclick = () => { haptic("tap"); if (state.agents.some(readyAgent)) showAgentSheet(); else d.settings().open("agents"); };
  $("pick-effort").onclick = () => { haptic("tap"); showEffortSheet(); };
  $("ag-undo").onclick = () => { haptic("tap"); undoLast(); };
  // More (the Agents app header): Undo last change, Agent settings. A second tap closes it.
  $("plus-btn").onclick = () => { if (!$("popup").hidden && !$("popup").dataset.out) { hidePopups(); return; } haptic("tap"); showPlusMenu(); };
  // Signed out or free-only: the empty state leads to Settings > Agents, the same place Provider's "Sign in" goes.
  $("ag-signin").onclick = () => { haptic("tap"); d.settings().open("agents"); };
  $("ag-signin-free").onclick = () => { haptic("tap"); d.settings().open("agents"); };
  $("ag-new").onclick = () => { haptic("tap"); newChat(true); };
  $("ag-hist").onclick = () => { hidePopups(); showChatsSheet(); };

  // ---------- keyboard: keep composer above the on-screen keyboard ----------
  const FIELD = "#prompt, #tr-input, #tr-rename, .cfield";
  function onViewport() {
    const vv = window.visualViewport;
    const kb = vv ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0;
    root.style.setProperty("--kb", kb + "px");
    root.classList.toggle("kb", kb > 50 || !!(document.activeElement && document.activeElement.matches && document.activeElement.matches(FIELD)));
    window.scrollTo(0, 0);
  }
  if (window.visualViewport) window.visualViewport.addEventListener("resize", onViewport);
  window.addEventListener("resize", onViewport);
  document.addEventListener("focusin", (e) => { if (e.target.matches && e.target.matches(FIELD)) onViewport(); });
  document.addEventListener("focusout", (e) => { if (e.target.matches && e.target.matches(FIELD)) setTimeout(onViewport, 0); });

  // ---------- live events ----------
  // The turn that belongs to an event: events carry `thread`, the old server sends none.
  const tidOf = (ev) => ev.thread || (S.legacy ? "legacy" : S.active);

  function findAsst(tid, turnId) {
    const c = S.msgs[tid];
    if (!c) return null;
    for (let i = c.list.length - 1; i >= 0; i--) {
      const m = c.list[i];
      if (m.role === "assistant" && (turnId == null || m.turn === turnId)) return m;
    }
    return null;
  }

  function startTurn(turn) {
    const tid = turn.thread || (S.legacy ? "legacy" : S.active);
    if (!tid) return;
    if (S.legacy && turn.agent) state.agent = turn.agent;
    let t = thread(tid);
    if (!t) {
      if (!S.legacy) { loadSession(); return; }
      t = legacyThread({ agent: turn.agent || state.agent });
    }
    const c = cacheOf(tid);
    if (c.list.some((m) => m.role === "assistant" && m.turn === turn.id)) { t.running = true; refreshAll(); return; }
    const ms = toMs(turn.startedAt) || Date.now();
    const iso = new Date(ms).toISOString();
    const u = { id: "u_" + turn.id, thread: tid, turn: turn.id, role: "user", ts: iso, text: turn.prompt || "", startedAt: ms };
    const a = { id: "a_" + turn.id, thread: tid, turn: turn.id, role: "assistant", ts: iso, text: "", steps: [], error: null, ok: null, endedAt: null, snapshot: null, model: turn.model || null, startedAt: ms };
    const prev = [...c.list].reverse().find((x) => x.role === "assistant");
    c.list.push(u, a);
    if (c.list.length > 500) c.list.splice(0, c.list.length - 500);
    if (prev && view.open && view.tid === tid) later(() => patchChg(prev));   // the older turn gives up its Done mark (#88)
    const q = S.queues[tid];
    if (q) { const i = q.indexOf(u.text); if (i >= 0) q.splice(i, 1); }
    t.running = true;
    t.last = { role: "user", text: u.text.slice(0, 140) };
    t.updatedAt = iso;
    if (S.legacy) legacyLive = { user: u, asst: a };
    S.dismissed = null;
    // A voice assistant turn runs in its own chat; the composer stays on the one the owner picked.
    if (tid !== S.active && !view.open && !csOpen() && !voiceWords(turn.prompt)) { S.active = tid; state.agent = t.agent; }
    if (view.open && view.tid === tid) {
      appendNode(buildMsg(u, true));
      appendNode(buildMsg(a, true));
      renderQueued();
      view.pinned = true;
    }
    sortThreads();
    refreshAll();
  }

  function onTextEvent(ev) {
    const tid = tidOf(ev);
    const m = findAsst(tid, ev.id);
    if (!m) return;
    const t = ev.text || "";
    if (!t) return;
    m.status = null;
    m.phase = "text";
    later(liveRows);
    if (ev.delta) m.text += t;
    else m.text = m.text ? m.text + "\n\n" + t : t;
    const n = view.open && view.tid === tid ? view.vn[m.id] : null;
    if (n) {
      n.mdEl.hidden = false;
      if (ev.delta) appendTail(n, t);
      scheduleMd(m, n);
      buildLive(m, n);
      stick();
    }
  }
  // A text node at the end of the last block shows the new characters at once; the next
  // markdown render (at most every 100 ms) replaces it.
  function appendTail(n, text) {
    if (!n.tail || !n.tail.isConnected) {
      let host = n.mdEl;
      const last = host.lastElementChild;
      if (last) {
        host = last;
        if (host.tagName === "UL" || host.tagName === "OL") host = host.lastElementChild || host;
        else if (host.tagName === "PRE") host = host.lastElementChild || host;
        else if (!/^(P|LI|H[1-4]|BLOCKQUOTE)$/.test(host.tagName)) host = n.mdEl;
      }
      n.tail = document.createTextNode("");
      host.append(n.tail);
    }
    n.tail.data += text;
  }
  function scheduleMd(m, n) {
    if (n.mdTimer) return;
    n.mdTimer = setTimeout(() => {
      n.mdTimer = 0;
      if (!n.root.isConnected) return;
      buildMdLive(m, n);
      stick();
    }, 100);
  }

  function onToolEvent(ev) {
    const tid = tidOf(ev);
    const m = findAsst(tid, ev.id);
    if (!m) return;
    m.status = null;
    m.phase = "tool";
    later(liveRows);
    m.steps.push({ kind: "tool", name: ev.name, detail: ev.detail, at: new Date().toISOString() });
    const n = view.open && view.tid === tid ? view.vn[m.id] : null;
    if (n) later(() => { buildSteps(m, n); buildLive(m, n); stick(); });
    if (tid === S.active) later(renderCard);
  }

  function onThinkingEvent(ev) {
    const tid = tidOf(ev);
    const m = findAsst(tid, ev.id);
    if (!m) return;
    m.phase = "thinking";
    later(liveRows);
    const last = m.steps[m.steps.length - 1];
    if (last && last.kind === "thinking") last.detail = (last.detail || "") + (ev.text || "");
    else m.steps.push({ kind: "thinking", name: "Thinking", detail: ev.text || "", at: new Date().toISOString() });
    const n = view.open && view.tid === tid ? view.vn[m.id] : null;
    if (n) later(() => { buildSteps(m, n); stick(); });
  }

  function onStatusEvent(ev) {
    const tid = tidOf(ev);
    const m = findAsst(tid, ev.id);
    if (!m) return;
    m.status = ev.text || null;
    later(liveRows);
    const n = view.open && view.tid === tid ? view.vn[m.id] : null;
    if (n) later(() => buildLive(m, n));
    if (tid === S.active) later(renderCard);
  }

  function onErrorEvent(ev) {
    const tid = tidOf(ev);
    const m = findAsst(tid, ev.id);
    if (!m) return;
    const text = ev.text || "Error";
    m.error = { text, code: ev.code || guessCode(text) };
    m.status = null;
    later(liveRows);
    const n = view.open && view.tid === tid ? view.vn[m.id] : null;
    if (n) later(() => { buildErr(m, n); buildLive(m, n); stick(); });
    if (tid === S.active) later(renderCard);
  }

  function onDoneEvent(ev) {
    const tid = tidOf(ev);
    const t = thread(tid);
    if (t) t.running = false;
    const m = findAsst(tid, ev.id);
    if (m) {
      m.ok = ev.ok !== false;
      m.endedAt = ev.endedAt || new Date().toISOString();
      m.snapshot = ev.snapshot || null;
      m.undone = false;
      m.status = null;
      if (t && m.text) t.last = { role: "assistant", text: m.text.slice(0, 140) };
      const n = view.open && view.tid === tid ? view.vn[m.id] : null;
      if (n) {
        clearTimeout(n.mdTimer);
        n.mdTimer = 0;
        n.stepsOpen = false;
        later(() => { buildMdOnce(m, n); buildSteps(m, n); buildLive(m, n); buildErr(m, n); patchChg(m); stick(); });
      }
      const stopped = m.error && m.error.code === "stopped";
      if (d.homeVisible() && !stopped) haptic(m.ok ? "success" : "error");
    }
    refreshAll();
    // Settle on what the server stored (final text, steps, snapshot), quietly.
    if (!S.legacy && tid) setTimeout(() => loadThread(tid), 400);
    d.maybeReload();
  }

  function onUndoneEvent(ev) {
    for (const c of Object.values(S.msgs)) {
      for (const m of c.list) {
        if (m.snapshot && m.snapshot.turn === ev.turn) { m.undone = ev.ok !== false; if (view.open) patchChg(m); }
      }
    }
    S.undone = null;
    later(renderCard);
  }

  function onQueuedEvent(ev) {
    const tid = tidOf(ev);
    if (!tid) return;
    const q = S.queues[tid] || (S.queues[tid] = []);
    if (q[q.length - 1] === ev.text && Date.now() - S.lastQueuedAt < 3000) return;     // we added it ourselves
    q.push(ev.text || "");
    const t = thread(tid);
    if (t && !S.legacy) t.queued = (t.queued || 0) + 1;
    if (tid === S.active) later(renderCardQueue);
    if (view.open && view.tid === tid) renderQueued();
  }

  // Returns true when the event was a chat event.
  function onEvent(ev) {
    switch (ev.type) {
      case "thread":
        if (ev.thread && !S.legacy) upsertThread(ev.thread);
        return true;
      case "dictation": onDictationEvent(ev); return true;
      case "agent-use": renderUse(ev); return false;      // assistant.js also follows it
      case "agents-changed": loadAgents(); return false;  // live sign-in/sign-out sync (#39)
      case "active":       // the composer's chat changed in the other place (the Agents page or the Agents app)
        if (!S.legacy && ev.id && ev.id !== S.active && thread(ev.id)) setActive(ev.id, false);
        return true;
      case "thread-deleted":
        dropThread(ev.id);
        return true;
      case "turn": if (ev.turn) startTurn({ ...ev.turn, thread: ev.turn.thread || ev.thread }); return true;
      case "text": onTextEvent(ev); return true;
      case "tool": onToolEvent(ev); return true;
      case "thinking": onThinkingEvent(ev); return true;
      case "status": onStatusEvent(ev); return true;
      case "error": onErrorEvent(ev); return true;
      case "done": onDoneEvent(ev); return true;
      case "undone": onUndoneEvent(ev); return false;      // app.js also refreshes settings history
      case "queued": onQueuedEvent(ev); return true;
      case "compose":      // share sheet "Ask agent" (shell/share.mjs): the shared text or file paths into the composer
        if (typeof ev.text === "string") {
          prompt.value = (prompt.value.trim() ? prompt.value.trimEnd() + "\n" : "") + ev.text;
          syncDraft(prompt, trInput);
          later(() => (view.open ? trInput : prompt).focus());   // the field on screen: an open chat's, not the hidden one
        }
        return true;
      default: return false;
    }
  }

  // Links in rendered markdown open in the native browser window.
  document.addEventListener("click", async (e) => {
    const a = e.target.closest(".md a");
    if (!a) return;
    e.preventDefault();
    try { await api("/api/open", { url: a.href }); } catch (err) { toast("Could not open link"); }
  });

  function pickFallbackAgent() {
    if (activeThread()?.last) return;
    if (readyAgent(agentById(state.agent))) return;
    const best = state.agents.find((a) => a.installed && a.loggedIn === true) || state.agents.find(readyAgent);
    if (best) state.agent = best.id;
  }

  async function loadAgents() {
    try {
      const r = await api("/api/agents");
      state.agents = Array.isArray(r) ? r : r.agents || [];
      S.modelsCache = {};
      pickFallbackAgent();
    } catch (e) { toast("Could not load agents"); }
    refreshAll();
  }
  function setAgents(list) { state.agents = list; S.modelsCache = {}; pickFallbackAgent(); refreshAll(); }

  // Back gesture: close the topmost chat thing. Returns true when something closed.
  function back() {
    if (!$("popup").hidden) { hidePopups(); return true; }
    if (closeSheet()) return true;
    return closeTranscript();
  }
  function closeAll() { hidePopups(); closeRowMenu(true); closeSheet(); closeTranscript(); }

  return {
    loadAgents, loadSession, setAgents, onEvent, onViewport, logoInto,
    running: anyRunning, tickTimer, back, closeAll, hidePopups, openTranscript,
    closeTranscript, undoLast, newChat, stopTurn, agentsShown,
    isOpen: () => view.open || csOpen() || !$("popup").hidden,
    sheetOpen: () => view.open || csOpen(),
    // The status poll reports the saved default agent; it only decides while no chat is active.
    statusAgent(id) { if (id && (S.legacy || !S.active) && id !== state.agent) { state.agent = id; refreshAll(); } },
    reconnect() { loadSession(); if (view.open && view.tid && !S.legacy) loadThread(view.tid); refreshUse(false); },
  };
}
