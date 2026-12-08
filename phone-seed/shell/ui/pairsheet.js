// "Send from another device" (board task #69, shell/pair.mjs, docs/ONBOARDING.md "Send a key to the phone"): one sheet
// for every long text the phone needs and can't paste yet (a fresh phone has nothing on its clipboard): the OpenCode Go
// API key in setup and Settings, an SSH public key in Settings > Privacy > Diagnostics > SSH, later Wi-Fi passwords.
// The sheet asks the server for a pairing link, shows its QR code and short URL, and waits. When text arrives it shows
// where it came from and a masked preview; "Use it" hands the text to onText, "Not mine" drops it and makes a new code.
// Closing the sheet closes the link: the server listens only while this sheet is open.
//
//   pairSheet({ kind: "key"|"ssh"|"text", title, what, onText(text), haptic? }) -> close()
//   pairButton(label, opts) -> a link-style button that opens the sheet

import { qr, drawQr } from "./qr.js";

const CSS = `
#pair-sheet { position: fixed; inset: 0; z-index: 9000; display: flex; align-items: flex-end; justify-content: center; }
#pair-sheet .ps-scrim { position: absolute; inset: 0; background: var(--scrim, rgba(0,0,0,0.55)); }
#pair-sheet .ps-card { position: relative; box-sizing: border-box; width: calc(100% - 32px * var(--u)); max-width: calc(440px * var(--u));
  max-height: calc(100% - 32px * var(--u)); overflow-y: auto; margin: 0 0 calc(16px * var(--u) + env(safe-area-inset-bottom));
  background: var(--surface-2); color: var(--text); border: 1px solid var(--border-2, transparent); border-radius: var(--radius-card, 20px);
  padding: calc(20px * var(--u)); display: flex; flex-direction: column; gap: calc(12px * var(--u));
  box-shadow: var(--shadow-pop, 0 12px 40px rgba(0,0,0,0.5)); }
#pair-sheet .ps-title { font-size: calc(17px * var(--t)); font-weight: 500; }
#pair-sheet .ps-text { font-size: calc(14px * var(--t)); color: var(--text-dim-2, var(--text)); line-height: 1.4; margin: 0; }
#pair-sheet .ps-small { font-size: calc(12px * var(--t)); color: var(--text-dim-2, var(--text)); line-height: 1.4; margin: 0; }
#pair-sheet .ps-qr { display: grid; place-items: center; }
#pair-sheet .ps-qr canvas { width: calc(176px * var(--u)); height: calc(176px * var(--u)); border-radius: calc(12px * var(--u)); image-rendering: pixelated; }
#pair-sheet .ps-url { font-family: var(--font-mono, monospace); font-size: calc(15px * var(--t)); text-align: center; user-select: text;
  -webkit-user-select: text; overflow-wrap: anywhere; }
#pair-sheet .ps-code { font-family: var(--font-mono, monospace); font-size: calc(22px * var(--t)); letter-spacing: 0.12em; text-align: center; font-weight: 600; }
#pair-sheet .ps-got { font-family: var(--font-mono, monospace); font-size: calc(14px * var(--t)); overflow-wrap: anywhere; padding: calc(10px * var(--u));
  border-radius: calc(10px * var(--u)); background: color-mix(in srgb, var(--text) 6%, transparent); }
#pair-sheet .ps-row { display: flex; gap: calc(10px * var(--u)); justify-content: flex-end; flex-wrap: wrap; }
#pair-sheet .ps-err { color: var(--danger, #c0262d); font-size: calc(14px * var(--t)); }
`;

const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const button = (label, cls, fn) => { const b = mk("button", "st-btn " + (cls || ""), label); b.type = "button"; b.addEventListener("click", fn); return b; };

async function postReal(path, body) {
  try {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
    let j = {};
    try { j = await r.json(); } catch { /* empty */ }
    return { status: r.status, ...(j && typeof j === "object" ? j : {}) };
  } catch {
    return { ok: false, status: 0, error: "The phone did not answer. Try again." };
  }
}

export function pairSheet({ kind = "text", title = "Send from another device", what = "the text", onText, haptic, preview } = {}) {
  let post = postReal;
  if (!document.getElementById("pair-css")) { const s = mk("style"); s.id = "pair-css"; s.textContent = CSS; document.head.append(s); }
  document.getElementById("pair-sheet")?.remove();
  const root = mk("div");
  root.id = "pair-sheet";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", title);
  const scrim = mk("div", "ps-scrim");
  const card = mk("div", "ps-card");
  root.append(scrim, card);
  document.body.append(root);
  let id = null, closed = false;
  const tap = (t) => { try { haptic?.(t); } catch { /* none */ } };

  function close() {
    if (closed) return;
    closed = true;
    window.removeEventListener("phone-event", onEvent);
    document.removeEventListener("keydown", onKey, true);
    if (id) post("/api/pair/close", { id });
    root.remove();
  }
  const onKey = (e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } };
  document.addEventListener("keydown", onKey, true);
  scrim.addEventListener("click", close);

  function paint(...nodes) { card.replaceChildren(mk("div", "ps-title", title), ...nodes); }

  function waiting(s) {
    id = s.id;
    const url = (s.urls || [])[0] || "";
    const box = mk("div", "ps-qr");
    if (url && qr(url)) {
      const cv = mk("canvas");
      cv.setAttribute("role", "img");
      cv.setAttribute("aria-label", "QR code of " + url);
      drawQr(cv, url, 352);
      box.append(cv);
    }
    const nodes = [
      mk("p", "ps-text", `On a computer or another phone on the same Wi-Fi, scan this code or open the address below, then paste ${what} there.`),
      box,
      mk("div", "ps-url", url),
    ];
    const usb = (s.hosts || []).findIndex((h) => /^usb/.test(h.iface));
    if (usb > 0) nodes.push(mk("p", "ps-small", "Over the USB cable: " + s.urls[usb]));
    nodes.push(mk("p", "ps-small", `If the page asks for a code, type ${s.code}. It works once and for 10 minutes. The text travels unencrypted on your network: use your own Wi-Fi or the USB cable. The phone asks before it uses anything.`));
    const row = mk("div", "ps-row");
    row.append(button("Cancel", "link", () => { tap("tick"); close(); }));
    paint(...nodes, row);
  }

  function received(r) {
    tap("success");
    const got = mk("div", "ps-got", r.preview || "");
    const use = button("Use it", "primary", async () => {
      use.disabled = true;
      const a = await post("/api/pair/accept", { id });
      if (!a.ok || typeof a.text !== "string") { use.disabled = false; failed(a.error || "Could not take it. Try again."); return; }
      id = null;            // the server closed the link with the accept
      tap("click");
      close();
      onText?.(a.text);
    });
    const no = button("Not mine", "", async () => {
      tap("tick");
      const s = await post("/api/pair/reject", { id });
      if (s.ok && s.open) waiting(s); else ended();
    });
    paint(mk("p", "ps-text", `Something arrived from ${r.from || "another device"} (${r.length} characters). Use it only if you just sent it.`),
      got, mk("div", "ps-row"));
    card.lastChild.append(no, use);
    use.focus();
  }

  function failed(msg) {
    paint(mk("div", "ps-err", msg), mk("div", "ps-row"));
    card.lastChild.append(button("Close", "", close), button("Try again", "primary", start));
  }
  function ended() {
    id = null;
    paint(mk("p", "ps-text", "The link has ended."), mk("div", "ps-row"));
    card.lastChild.append(button("Close", "", close), button("New link", "primary", start));
  }

  function onEvent(e) {
    const d = e.detail || {};
    if (d.type !== "pair" || !id || d.id !== id || closed) return;
    if (d.state === "received" && d.received) received(d.received);
    else if (d.state === "closed") ended();
  }
  window.addEventListener("phone-event", onEvent);

  // The setup preview (welcome.js S.preview) opens no link: a pretend one, and a pretend key arrives after 1.5 s.
  if (preview) {
    const fake = { ok: true, open: true, id: "preview", code: "K7Q4M2", urls: ["http://192.168.1.50:7790/K7Q4M2"], hosts: [{ iface: "wlan0", address: "192.168.1.50" }] };
    post = async (p) => (p === "/api/pair/accept" ? { ok: true, text: kind === "ssh" ? "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPreviewPreviewPreview preview@computer" : "sk-preview-0000000000000000" }
      : p === "/api/pair/reject" ? fake : { ok: true });
    setTimeout(() => { if (!closed && id === "preview") received({ preview: kind === "ssh" ? "ssh-ed25519 …wPreview preview@computer" : "sk-p…0000", length: 27, from: "192.168.0.20" }); }, 1500);
    waiting(fake);
    return close;
  }

  async function start() {
    paint(mk("p", "ps-text", "Opening a link…"));
    const s = await post("/api/pair/open", { kind, label: title });
    if (closed) { if (s.id) post("/api/pair/close", { id: s.id }); return; }
    if (!s.ok || !s.open) { failed(s.error || "Could not open a link."); return; }
    waiting(s);
  }
  start();
  return close;
}

// The usual way in: a quiet button under a field, "Send from another device".
export function pairButton(label, opts) {
  const b = button(label || "Send from another device", "link", () => pairSheet(opts));
  b.classList.add("ps-open");
  return b;
}
