// The location permission sheet, on the overlay page (shell/ui/overlay.html) so it shows above any app.
// shell/location-perm.mjs sends {type:"location-ask", ask:{id, app, name, kind, builtin, apps}} the first time an app
// wants the location, and {type:"location-ask", done:id} when it is answered or gives up. The sheet offers Precise or
// Approximate, then While using the app, Only this time, or Don't allow (POST /api/location/answer). docs/GPS.md
// "Permissions". It takes the whole overlay (window.phoneOverlay.claim) while up, renews the claim every 20 s and
// closes by itself after 44 s (the server forgets an unanswered ask at 45 s and asks again next time).
// Idle cost: none. No timers while nothing is shown.

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const post = (p, b) => fetch(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b || {}) }).then((r) => r.json()).catch(() => ({ ok: false }));
const ov = () => window.phoneOverlay;
const hap = (p) => { try { window.phoneCC && window.phoneCC.hap(p); } catch (e) { /* no haptics */ } };
const reduce = () => matchMedia("(prefers-reduced-motion: reduce)").matches || document.documentElement.dataset.rm === "1";
const CLAIM = "location-ask";

const style = el("style");
style.textContent = `
#la-scrim { position: fixed; inset: 0; background: rgba(0, 0, 0, .5); opacity: 0; transition: opacity .2s; }
#la-scrim.in { opacity: 1; }
#la { position: fixed; left: calc(18px * var(--u)); right: calc(18px * var(--u)); top: 50%; transform: translateY(-50%) scale(.94); opacity: 0;
  transition: opacity .2s, transform .28s cubic-bezier(0.2, 0.9, 0.25, 1); background: var(--surface); color: var(--text);
  border-radius: calc(28px * var(--u)); padding: calc(24px * var(--u)) calc(20px * var(--u)) calc(16px * var(--u)); box-shadow: 0 16px 50px rgba(0, 0, 0, .45);
  display: flex; flex-direction: column; align-items: center; text-align: center; }
#la.in { opacity: 1; transform: translateY(-50%) scale(1); }
#la .la-ic { width: calc(52px * var(--u)); height: calc(52px * var(--u)); border-radius: calc(14px * var(--u)); background: var(--surface-2); overflow: hidden;
  display: grid; place-items: center; font-size: calc(22px * var(--t)); font-weight: 600; color: var(--text); }
#la .la-ic img { width: 100%; height: 100%; object-fit: cover; display: block; }
#la h2 { font-size: calc(19px * var(--t)); font-weight: 600; line-height: 1.3; margin: calc(14px * var(--u)) 0 calc(6px * var(--u)); }
#la p { font-size: calc(13.5px * var(--t)); color: var(--text-dim); line-height: 1.4; margin: 0 0 calc(14px * var(--u)); }
#la .la-acc { display: flex; gap: calc(12px * var(--u)); margin-bottom: calc(16px * var(--u)); }
#la .la-opt { width: calc(118px * var(--u)); padding: calc(10px * var(--u)) 0 calc(8px * var(--u)); border-radius: calc(18px * var(--u)); background: transparent;
  color: var(--text-dim); font-size: calc(13.5px * var(--t)); display: flex; flex-direction: column; align-items: center; gap: calc(8px * var(--u));
  border: 2px solid transparent; }
#la .la-opt.on { border-color: var(--accent); color: var(--text); }
#la .la-map { width: calc(84px * var(--u)); height: calc(84px * var(--u)); border-radius: 50%; position: relative; overflow: hidden;
  background: linear-gradient(135deg, #3d6f5a 0 30%, #5b8f74 30% 55%, #7aa98d 55% 100%); }
#la .la-map::before { content: ""; position: absolute; left: 0; right: 0; top: 46%; height: 6%; background: rgba(255, 255, 255, .55); }
#la .la-map::after { content: ""; position: absolute; top: 0; bottom: 0; left: 58%; width: 5%; background: rgba(255, 255, 255, .45); }
#la .la-dot { position: absolute; z-index: 1; left: 50%; top: 50%; width: 14px; height: 14px; margin: -7px 0 0 -7px; border-radius: 50%; background: #2f7cf6;
  box-shadow: 0 0 0 3px #fff, 0 0 0 12px rgba(47, 124, 246, .25); }
#la .la-area { position: absolute; z-index: 1; left: 50%; top: 50%; width: 64px; height: 64px; margin: -32px 0 0 -32px; border-radius: 50%;
  background: rgba(47, 124, 246, .35); border: 2px solid rgba(47, 124, 246, .8); }
#la .la-btns { align-self: stretch; display: flex; flex-direction: column; gap: calc(8px * var(--u)); }
#la .la-btns button { height: calc(48px * var(--u)); border-radius: var(--radius-pill); background: var(--surface-2); color: var(--accent);
  font-size: calc(15.5px * var(--t)); font-weight: 600; }
#la .la-btns button:active, #la .la-opt:active { opacity: .6; }
`;
document.head.append(style);

let cur = null;                  // {ask, root, scrim, renew, auto, precise}
const queue = [];

function iconFor(a) {
  const box = el("div", "la-ic");
  const url = a.builtin ? "/api/appicon?app=" + encodeURIComponent(a.app) + "&size=104"
    : a.kind === "geoclue" ? "/api/appicon?class=" + encodeURIComponent(a.app.slice(3)) + "&size=104" : null;
  const letter = () => { box.textContent = (a.name || "?").replace(/^www\./, "").slice(0, 1).toUpperCase(); };
  if (url) { const i = el("img"); i.alt = ""; i.src = url; i.onerror = () => { i.remove(); letter(); }; box.append(i); } else letter();
  return box;
}

function show(a) {
  if (cur && cur.ask.id === a.id) return;
  if (queue.some((q) => q.id === a.id)) return;
  if (cur || (ov() && ov().locked && ov().locked())) { queue.push(a); return; }
  if (ov() && !ov().claim(CLAIM, true)) { ov().claim(CLAIM, false); ov().claim(CLAIM, true); }
  const scrim = el("div"); scrim.id = "la-scrim";
  const root = el("section"); root.id = "la"; root.setAttribute("role", "dialog"); root.setAttribute("aria-modal", "true");
  const c = (cur = { ask: a, root, scrim, renew: 0, auto: 0, precise: true });
  const title = a.builtin ? "Allow the phone's apps to use your location?" : `Allow ${a.name} to use your location?`;
  const sub = a.builtin ? `${(a.apps || ["Weather", "Camera"]).join(", ")}. You can change each one later in Settings, Location.`
    : a.kind === "web" ? "This website asks where you are. You can change it later in Settings, Location."
      : "You can change it later in Settings, Location.";
  root.setAttribute("aria-label", title);
  const acc = el("div", "la-acc");
  const opt = (precise, label) => {
    const b = el("button", "la-opt" + (precise ? " on" : ""));
    const m = el("div", "la-map"); m.append(el("i", precise ? "la-dot" : "la-area"));
    b.append(m, el("span", "", label));
    b.onclick = () => { hap("tick"); c.precise = precise; acc.querySelectorAll(".la-opt").forEach((x) => x.classList.toggle("on", x === b)); };
    return b;
  };
  acc.append(opt(true, "Precise"), opt(false, "Approximate"));
  const btns = el("div", "la-btns");
  const choose = (choice, label) => { const b = el("button", "", label); b.onclick = () => answer(c, choice); btns.append(b); };
  choose("while", a.builtin ? "Allow while using the apps" : "While using the app");
  if (!a.builtin) choose("once", "Only this time");
  choose("deny", "Don't allow");
  root.append(iconFor(a), el("h2", "", title), el("p", "", sub), acc, btns);
  document.body.append(scrim, root);
  requestAnimationFrame(() => { if (cur === c) { scrim.classList.add("in"); root.classList.add("in"); } });
  if (reduce()) { scrim.style.transition = root.style.transition = "none"; }
  hap("tick");
  c.renew = setInterval(() => { if (cur === c && ov()) ov().claim(CLAIM, true); }, 20000);
  c.auto = setTimeout(() => { if (cur === c) close(); }, 44000);
  console.log("location-ask: " + a.id + " " + (a.builtin ? "built-in apps" : a.app));
}

async function answer(c, choice) {
  if (cur !== c) return;
  hap(choice === "deny" ? "tick" : "success");
  const r = await post("/api/location/answer", { id: c.ask.id, choice, precise: c.precise });
  if (!r.ok) console.log("location-ask: answer refused: " + (r.error || "?"));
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
    const r = await fetch("/api/location/asks").then((x) => x.json());
    for (const a of (r && r.asks) || []) show(a);
  } catch (e) { /* the server is restarting */ }
}

function onEvent(ev) {
  if (ev.type === "location-ask") {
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
