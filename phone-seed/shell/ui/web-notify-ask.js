// "Allow <site> to send notifications?" for a site in the Browser or a web app (owner 2026-11-25), on the overlay page
// (shell/ui/overlay.html) so it shows above the app. shell/webnotify.mjs sends {type:"web-notify-ask", ask:{id, origin,
// host, name, app}} the first time a site asks for notification permission, and {type:"web-notify-ask", done:id} when
// it is answered or gives up. Allow or Don't allow (POST /api/web-notify/answer); Settings, Privacy, Website notifications
// changes it later. Built like the app access sheet (app-access-ask.js): claims the overlay while up, renews every
// 20 s, closes by itself after 44 s (the server gives up at 45 s and the site may ask again).
// Idle cost: none. No timers while nothing is shown.

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const post = (p, b) => fetch(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b || {}) }).then((r) => r.json()).catch(() => ({ ok: false }));
const ov = () => window.phoneOverlay;
const hap = (p) => { try { window.phoneCC && window.phoneCC.hap(p); } catch (e) { /* no haptics */ } };
const reduce = () => matchMedia("(prefers-reduced-motion: reduce)").matches || document.documentElement.dataset.rm === "1";
const CLAIM = "web-notify-ask";

const style = el("style");
style.textContent = `
#wn-scrim { position: fixed; inset: 0; background: rgba(0, 0, 0, .5); opacity: 0; transition: opacity .2s; }
#wn-scrim.in { opacity: 1; }
#wn { position: fixed; left: calc(18px * var(--u)); right: calc(18px * var(--u)); top: 50%; transform: translateY(-50%) scale(.94); opacity: 0;
  transition: opacity .2s, transform .28s cubic-bezier(0.2, 0.9, 0.25, 1); background: var(--surface); color: var(--text);
  border-radius: calc(28px * var(--u)); padding: calc(24px * var(--u)) calc(20px * var(--u)) calc(16px * var(--u)); box-shadow: 0 16px 50px rgba(0, 0, 0, .45);
  display: flex; flex-direction: column; align-items: center; text-align: center; }
#wn.in { opacity: 1; transform: translateY(-50%) scale(1); }
#wn .wn-ic { width: calc(52px * var(--u)); height: calc(52px * var(--u)); border-radius: calc(14px * var(--u)); background: var(--surface-2); overflow: hidden;
  display: grid; place-items: center; font-size: calc(22px * var(--t)); font-weight: 600; color: var(--text); }
#wn .wn-ic img { width: 100%; height: 100%; object-fit: cover; display: block; }
#wn h2 { font-size: calc(19px * var(--t)); font-weight: 600; line-height: 1.3; margin: calc(14px * var(--u)) 0 calc(6px * var(--u)); overflow-wrap: anywhere; }
#wn p { font-size: calc(13.5px * var(--t)); color: var(--text-dim); line-height: 1.4; margin: 0 0 calc(16px * var(--u)); overflow-wrap: anywhere; }
#wn .wn-btns { align-self: stretch; display: flex; flex-direction: column; gap: calc(8px * var(--u)); }
#wn .wn-btns button { height: calc(48px * var(--u)); border-radius: var(--radius-pill); background: var(--surface-2); color: var(--accent);
  font-size: calc(15.5px * var(--t)); font-weight: 600; }
#wn .wn-btns button:active { opacity: .6; }
`;
document.head.append(style);

let cur = null;                  // {ask, root, scrim, renew, auto}
const queue = [];

// The web app's own icon when the site is one, else the site's first letter.
function iconFor(a) {
  const box = el("div", "wn-ic");
  const letter = () => { box.textContent = (a.name || a.host || "?").slice(0, 1).toUpperCase(); };
  if (!a.app) { letter(); return box; }
  const i = el("img"); i.alt = ""; i.src = "/api/appicon?app=" + encodeURIComponent(a.app) + "&size=104";
  i.onerror = () => { i.remove(); letter(); };
  box.append(i);
  return box;
}

function show(a) {
  if (cur && cur.ask.id === a.id) return;
  if (queue.some((q) => q.id === a.id)) return;
  if (cur || (ov() && ov().locked && ov().locked())) { queue.push(a); return; }
  if (ov() && !ov().claim(CLAIM, true)) { ov().claim(CLAIM, false); ov().claim(CLAIM, true); }
  const scrim = el("div"); scrim.id = "wn-scrim";
  const root = el("section"); root.id = "wn"; root.setAttribute("role", "dialog"); root.setAttribute("aria-modal", "true");
  const c = (cur = { ask: a, root, scrim, renew: 0, auto: 0 });
  const title = `Allow ${a.name || a.host} to send notifications?`;
  root.setAttribute("aria-label", title);
  const btns = el("div", "wn-btns");
  const choose = (choice, label) => { const b = el("button", "", label); b.onclick = () => answer(c, choice); btns.append(b); };
  choose("allow", "Allow");
  choose("deny", "Don't allow");
  root.append(iconFor(a), el("h2", "", title),
    el("p", "", (a.name && a.name !== a.host ? a.host + ". " : "") + "You can change it later in Settings, Privacy."), btns);
  document.body.append(scrim, root);
  requestAnimationFrame(() => { if (cur === c) { scrim.classList.add("in"); root.classList.add("in"); } });
  if (reduce()) { scrim.style.transition = root.style.transition = "none"; }
  hap("tick");
  c.renew = setInterval(() => { if (cur === c && ov()) ov().claim(CLAIM, true); }, 20000);
  c.auto = setTimeout(() => { if (cur === c) close(); }, 44000);
  console.log("web-notify-ask: " + a.id + " " + a.origin);
}

async function answer(c, choice) {
  if (cur !== c) return;
  hap(choice === "deny" ? "tick" : "success");
  const r = await post("/api/web-notify/answer", { id: c.ask.id, choice });
  if (!r.ok) console.log("web-notify-ask: answer refused: " + (r.error || "?"));
  close();
}

function close(instant) {
  const c = cur;
  if (!c) return;
  cur = null;
  clearInterval(c.renew); clearTimeout(c.auto);
  const end = () => { c.scrim.remove(); c.root.remove(); if (!cur) { ov() && ov().claim(CLAIM, false); next(); } };
  if (instant || reduce()) end();
  else { c.scrim.classList.remove("in"); c.root.classList.remove("in"); setTimeout(end, 220); }
}
function next() { const a = queue.shift(); if (a) show(a); }

async function loadPending() {
  try {
    const r = await fetch("/api/web-notify/asks").then((x) => x.json());
    for (const a of (r && r.asks) || []) show(a);
  } catch (e) { /* the server is restarting */ }
}

function onEvent(ev) {
  if (ev.type === "web-notify-ask") {
    if (ev.ask) show(ev.ask);
    else if (ev.done) {
      const i = queue.findIndex((q) => q.id === ev.done); if (i >= 0) queue.splice(i, 1);
      if (cur && cur.ask.id === ev.done) close();
    }
  } else if (ev.type === "lock") { if (cur) { queue.unshift(cur.ask); close(true); } }
  else if (ev.type === "unlock") setTimeout(loadPending, 600);
}
if (window.phoneCC) window.phoneCC.onEvent(onEvent);
else window.addEventListener("phonecc", () => window.phoneCC.onEvent(onEvent), { once: true });
loadPending();
