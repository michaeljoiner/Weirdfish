"use strict";
// Live Text in the Photos viewer: the words of any picture (and its QR codes and barcodes) read on the phone by
// shell/shots.mjs (tesseract, zbarimg; POST /api/photos/ocr, cached on disk), laid over the picture so a drag selects
// words, a tap picks a line; Copy, Select all, Translate, and chips for links, mail addresses, phone numbers and codes.
// Same behaviour as the Screenshots app's Live Text.
(() => {
  const lt = $("vlt"), acts = $("vacts"), busy = $("vbusy");
  let on = false, ocr = null, words = [], sel = null, it = null, rect = { x: 0, y: 0, w: 0, h: 0 }, drag = null, seq = 0;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const haptic = (p) => fetch("/api/haptic", { method: "POST", body: JSON.stringify({ pattern: p }) }).catch(() => {});

  function place() {   // the picture as drawn (zoom is 1 while Live Text is on)
    const slide = V.el.get(it && it.id), img = slide && slide.querySelector("img");
    if (!img || !img.naturalWidth) return false;
    const r = img.getBoundingClientRect(), v = $("viewer").getBoundingClientRect();
    rect = { x: r.left - v.left, y: r.top - v.top, w: r.width, h: r.height };
    return true;
  }
  function draw() {
    lt.textContent = "";
    if (!ocr) return;
    if (!place()) { setTimeout(() => on && draw(), 250); return; }   // the picture is still loading
    const s = rect.w / (ocr.w || 1), pad = 3;
    for (const l of ocr.lines) {
      const d = el("div", "ln");
      d.style.cssText = `left:${rect.x + l.x * s - pad}px;top:${rect.y + l.y * s - pad}px;width:${l.w * s + 2 * pad}px;height:${l.h * s + 2 * pad}px`;
      lt.append(d);
    }
    words.forEach((w, i) => {
      const d = el("div", "wd");
      d.dataset.i = i;
      d.style.cssText = `left:${rect.x + w.x * s - 2}px;top:${rect.y + w.y * s - 4}px;width:${w.w * s + 4}px;height:${w.h * s + 8}px`;
      lt.append(d);
    });
    paintSel();
  }
  function paintSel() {
    const [a, b] = sel ? [Math.min(...sel), Math.max(...sel)] : [-1, -2];
    for (const d of lt.querySelectorAll(".wd")) { const i = +d.dataset.i; d.classList.toggle("sel", i >= a && i <= b); }
  }
  const selText = () => {
    if (!sel) return "";
    const [a, b] = [Math.min(...sel), Math.max(...sel)];
    let out = "", li = -1;
    for (let i = a; i <= b; i++) { const w = words[i]; out += (li === -1 ? "" : w.li !== li ? "\n" : " ") + w.text; li = w.li; }
    return out;
  };
  function wordAt(x, y) {
    const e = document.elementFromPoint(x, y);
    if (e && e.classList.contains("wd")) return +e.dataset.i;
    const r = lt.getBoundingClientRect(), s = rect.w / (ocr.w || 1), px = (x - r.left - rect.x) / s, py = (y - r.top - rect.y) / s;
    let best = -1, bd = 1e9;
    words.forEach((w, i) => {
      const dx = Math.max(w.x - px, 0, px - w.x - w.w), dy = Math.max(w.y - py, 0, py - w.y - w.h), d = dx * dx + dy * dy * 4;
      if (d < bd) { bd = d; best = i; }
    });
    return bd < (60 / s) ** 2 ? best : -1;
  }
  lt.addEventListener("pointerdown", (e) => {
    if (!words.length) return;
    const i = wordAt(e.clientX, e.clientY);
    drag = { i, x: e.clientX, y: e.clientY, moved: false, id: e.pointerId };
    if (i >= 0) lt.setPointerCapture(e.pointerId);
  });
  lt.addEventListener("pointermove", (e) => {
    if (!drag || drag.i < 0 || e.pointerId !== drag.id) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 8) return;
    if (!drag.moved) { drag.moved = true; sel = [drag.i, drag.i]; haptic("tick"); }
    const j = wordAt(e.clientX, e.clientY);
    if (j >= 0 && j !== sel[1]) { sel = [drag.i, j]; paintSel(); }
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag; drag = null;
    if (!d.moved) {
      if (d.i < 0) sel = null;
      else {   // a tap picks the whole line
        const li = words[d.i].li, first = words.findIndex((w) => w.li === li);
        let last = first; while (last + 1 < words.length && words[last + 1].li === li) last++;
        sel = [first, last]; haptic("tick");
      }
    }
    paintSel(); showActs();
  };
  lt.addEventListener("pointerup", end);
  lt.addEventListener("pointercancel", end);

  const URL_RE = /\b((?:https?:\/\/|www\.)[^\s<>"']+|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|app|co|uk|de|fr|edu|gov|me|ai|tv|gg|xyz)(?:\/[^\s<>"']*)?)/gi;
  const MAIL_RE = /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g;
  const TEL_RE = /(?:\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g;
  function detect(text) {
    const out = [], seen = new Set();
    const add = (kind, v) => { const k = kind + v; if (!seen.has(k)) { seen.add(k); out.push({ kind, v }); } };
    for (const m of text.matchAll(MAIL_RE)) add("mail", m[0]);
    for (const m of text.replace(MAIL_RE, " ").matchAll(URL_RE)) add("url", m[0].replace(/[.,;:)]+$/, ""));
    for (const m of text.matchAll(TEL_RE)) add("tel", m[0]);
    return out.slice(0, 4);
  }
  async function copy(text) {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch (e) {}
    if (!ok) { try { ok = (await api("/api/shots/clip", { text })).ok; } catch (e) {} }
    if (ok) haptic("success"); else toast("Could not copy");     // success: the system Copied chip (#198)
  }
  const openURL = (u) => { if (!/^https?:\/\//i.test(u)) u = "https://" + u; api("/api/open", { url: u }).catch(() => {}); };
  function showActs() {
    acts.textContent = "";
    if (!on) return;
    const chip = (label, cls, fn) => { const b = el("button", "chip " + (cls || ""), label); b.onclick = () => { haptic("tick"); fn(); }; acts.append(b); };
    const t = selText();
    if (t) {
      chip("Copy", "pri", () => copy(t));
      chip("Select all", "", () => { sel = [0, words.length - 1]; paintSel(); showActs(); });
      chip("Translate", "", () => translate(t));
    } else if (words.length) {
      chip("Copy all", "pri", () => copy(ocr.text));
      chip("Translate", "", () => translate(ocr.text));
    }
    for (const d of detect(t || (ocr ? ocr.text : ""))) {
      if (d.kind === "url") chip("Open " + d.v.replace(/^https?:\/\//, ""), "dt", () => openURL(d.v));
      else chip("Copy " + d.v, "dt", () => copy(d.v));
    }
    if (!t && ocr) for (const c of ocr.codes) {
      if (/^https?:\/\//i.test(c.data)) chip("QR: open " + c.data.replace(/^https?:\/\//, "").slice(0, 32), "dt", () => openURL(c.data));
      else if (/^WIFI:/i.test(c.data)) {     // a Wi-Fi code: join it (shell/wifiplus.mjs, board #60)
        const m = /(?:^WIFI:|;)S:((?:\\.|[^;])*)/i.exec(c.data), ssid = m ? m[1].replace(/\\(.)/g, "$1") : "the network";
        chip("Join Wi-Fi " + ssid.slice(0, 28), "dt", async () => {
          let r;
          try { r = await api("/api/wifi/join", { qr: c.data }); } catch (e) { r = { ok: false, error: "The server did not answer" }; }
          toast(r && r.ok !== false ? "Connected to " + ssid : (r && r.error) || "Could not join " + ssid);
        });
      }
      else chip("Code: copy " + c.data.slice(0, 32), "dt", () => copy(c.data));
    }
  }
  async function translate(t) {   // the Bergamot engine (shell/translate.mjs): the result in a sheet
    const s = sheet(`<h2>Translating on the phone</h2><p id="lt-out" style="font-size:17px;line-height:1.4;white-space:pre-wrap;max-height:46vh;overflow-y:auto;color:var(--text);user-select:text;-webkit-user-select:text">...</p><div class="two"><button data-v="0">Close</button><button class="pri" data-v="1" disabled>Copy</button></div>`,
      (el2, close) => el2.addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; if (b.dataset.v === "1") copy(el2.querySelector("#lt-out").textContent); else close(); }));
    let r;
    try { r = await api("/api/translate", { text: t }); } catch (e) { r = { ok: false, error: "The server did not answer" }; }
    const out = s.el.querySelector("#lt-out");
    if (!out) return;
    if (!r.ok) { s.el.querySelector("h2").textContent = "Translate"; out.textContent = r.error || "Could not translate"; return; }
    const names = { en: "English", bg: "Bulgarian", cs: "Czech", de: "German", es: "Spanish", et: "Estonian", fr: "French", it: "Italian", pt: "Portuguese", ru: "Russian", uk: "Ukrainian" };
    s.el.querySelector("h2").textContent = (names[r.from] || r.from) + " to " + (names[r.to] || r.to) + ", " + r.ms + " ms";
    out.textContent = r.text; s.el.querySelector('[data-v="1"]').disabled = false;
  }

  function off() {
    if (!on) return false;
    on = false; ocr = null; words = []; sel = null; ++seq;
    lt.hidden = true; lt.textContent = ""; acts.textContent = ""; busy.hidden = true;
    const b = $("vbar").querySelector('[data-a="text"]'); if (b) b.classList.remove("on");
    return true;
  }
  async function start(item, auto) {
    if (on) return;
    it = item || cur();
    if (!it || it.k !== "i") return;
    on = true; const my = ++seq;
    if (V.z !== 1 || V.px || V.py) { V.z = 1; V.px = V.py = 0; layout(false); }
    setChrome(true);
    lt.hidden = false; busy.hidden = false;
    let r;
    try { r = await api("/api/photos/ocr", { id: it.id }); } catch (e) { r = { ok: false, error: "The server did not answer" }; }
    if (my !== seq || !on) return;
    busy.hidden = true;
    if (!r.ok) { toast(r.error || "Could not read the text"); off(); return; }
    ocr = r; words = [];
    r.lines.forEach((l, li) => l.words.forEach((w) => words.push({ ...w, li })));
    if (!words.length && !r.codes.length) { toast("No text found"); off(); return; }
    draw(); showActs();
  }
  window.liveText = {
    toggle() { if (on) off(); else start(); },
    start, off,
    active: () => on, redraw: () => on && draw(),
  };
  addEventListener("resize", () => on && draw());
})();
