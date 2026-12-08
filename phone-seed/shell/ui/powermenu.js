// The power menu (ui lane, board #53; server side shell/powermenu.mjs, docs/SHELL.md "Power menu"), on the overlay page so
// it shows above any app. bin/power-key opens it when the power key is held 1.2 s with the screen on; the server sends
// {type:"power-menu", open:true} and this page asks for the opening's nonce. Power off and Restart take a second tap within 3 s ("Tap again to power off", as Android's
// power menu confirms); Emergency shows what this phone can do without a SIM; Cancel or a tap outside closes it, and so does the lock.
// It takes the whole overlay (window.phoneOverlay.claim) while up and closes by itself after 30 s. No timers at rest.
// lock.html can load it too (the lock surface is above the overlay): it needs only the page's theme variables, and a
// page without window.phoneCC calls window.phonePowerMenu.event(ev) from its own event stream.

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const post = (p, b) => fetch(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b || {}) }).then((r) => r.json()).catch(() => ({ ok: false }));
const ov = () => window.phoneOverlay;
const hap = (p) => { try { if (window.phoneCC) window.phoneCC.hap(p); else post("/api/haptic", { pattern: p }); } catch (e) { /* no haptics */ } };
const reduce = () => matchMedia("(prefers-reduced-motion: reduce)").matches || document.documentElement.dataset.rm === "1";
const CLAIM = "power-menu";
const CONFIRM_MS = 3000, AUTO_CLOSE_MS = 30000;

const style = el("style");
style.textContent = `
#pm-scrim { position: fixed; inset: 0; z-index: 200; background: rgba(0, 0, 0, .62); opacity: 0; transition: opacity .2s; }
#pm-scrim.in { opacity: 1; }
#pm { position: fixed; z-index: 201; left: calc(24px * var(--u)); right: calc(24px * var(--u)); top: 50%; transform: translateY(-50%) scale(.94); opacity: 0;
  transition: opacity .2s, transform .28s cubic-bezier(0.2, 0.9, 0.25, 1); display: flex; flex-direction: column; gap: calc(12px * var(--u)); }
#pm.in { opacity: 1; transform: translateY(-50%) scale(1); }
#pm .pm-btn { display: flex; align-items: center; gap: calc(16px * var(--u)); min-height: calc(68px * var(--u)); padding: 0 calc(18px * var(--u)) 0 calc(10px * var(--u));
  border-radius: calc(34px * var(--u)); background: var(--surface-2); color: var(--text); font: inherit; font-size: calc(17px * var(--t)); font-weight: 500;
  border: 1px solid var(--border-2); text-align: left; transition: background .15s, color .15s; }
#pm .pm-btn:active { opacity: .7; }
#pm .pm-btn[hidden] { display: none; }
#pm .pm-ic { width: calc(48px * var(--u)); height: calc(48px * var(--u)); flex: none; border-radius: 50%; background: var(--surface); display: grid; place-items: center; }
#pm .pm-ic i { width: 56%; height: 56%; background: currentColor; -webkit-mask: var(--m) center / contain no-repeat; mask: var(--m) center / contain no-repeat; }
#pm .pm-t { display: flex; flex-direction: column; gap: calc(2px * var(--u)); }
#pm .pm-t small { font-size: calc(13px * var(--t)); font-weight: 400; color: var(--text-dim); }
#pm .pm-btn.arm { background: var(--danger); color: #fff; border-color: transparent; }
#pm .pm-btn.arm small { color: rgba(255, 255, 255, .85); }
#pm .pm-btn.arm .pm-ic { background: rgba(255, 255, 255, .2); }
#pm .pm-em .pm-ic { background: var(--danger); color: #fff; }
#pm .pm-cancel { align-self: center; min-height: 44px; padding: 0 calc(24px * var(--u)); margin-top: calc(6px * var(--u)); border-radius: var(--radius-pill);
  background: transparent; color: #fff; font: inherit; font-size: calc(16px * var(--t)); font-weight: 500; border: 0; }
#pm .pm-cancel[hidden] { display: none; }
#pm .pm-note { color: #fff; text-align: center; margin: 0; font-size: calc(14px * var(--t)); }
#pm .pm-panel { background: var(--surface-2); color: var(--text); border: 1px solid var(--border-2); border-radius: calc(28px * var(--u));
  padding: calc(20px * var(--u)); display: flex; flex-direction: column; gap: calc(10px * var(--u)); }
#pm .pm-panel h2 { margin: 0; font-size: calc(20px * var(--t)); font-weight: 600; }
#pm .pm-panel p { margin: 0; font-size: calc(14.5px * var(--t)); line-height: 1.4; color: var(--text-dim); }
#pm .pm-loc { font-family: var(--font-mono); font-size: calc(15px * var(--t)); color: var(--text); line-height: 1.5; white-space: pre-line; user-select: text; -webkit-user-select: text; }
#pm .pm-row { display: flex; gap: calc(10px * var(--u)); }
#pm .pm-row button { flex: 1; min-height: 48px; border-radius: var(--radius-pill); background: var(--surface); color: var(--text); font: inherit;
  font-size: calc(15px * var(--t)); font-weight: 500; border: 1px solid var(--border-2); }
#pm .pm-row button.on { background: var(--accent); color: var(--accent-text); border-color: transparent; }
#pm-off { position: fixed; inset: 0; z-index: 210; background: #000; color: #fff; display: grid; place-items: center; font-size: calc(17px * var(--t));
  opacity: 0; transition: opacity .3s; }
#pm-off.in { opacity: 1; }
`;
document.head.append(style);

let cur = null;          // {nonce, scrim, root, auto, armed, armT}

function icon(name) { const c = el("span", "pm-ic"); const i = el("i"); i.style.setProperty("--m", "url(pm/" + name + ".png)"); c.append(i); return c; }
function button(cls, name, title, sub, fn) {
  const b = el("button", "pm-btn " + cls);
  b.type = "button";
  const t = el("span", "pm-t");
  const tt = el("span", "", title), st = el("small", "", sub || "");
  st.hidden = !sub;
  t.append(tt, st);
  b.append(icon(name), t);
  Object.assign(b, { _t: tt, _s: st, _title: title, _sub: sub || "" });
  b.onclick = () => fn(b);
  return b;
}

function show(nonce) {
  if (cur) { cur.nonce = nonce; return; }
  if (ov() && !ov().claim(CLAIM, true)) { ov().claim(CLAIM, false); ov().claim(CLAIM, true); }
  const scrim = el("div"); scrim.id = "pm-scrim";
  const root = el("section"); root.id = "pm"; root.setAttribute("role", "dialog"); root.setAttribute("aria-modal", "true"); root.setAttribute("aria-label", "Power menu");
  const c = (cur = { nonce, scrim, root, auto: 0, armed: null, armT: 0 });
  const arm = (b, action, again) => {
    if (c.armed === b) { go(c, action); return; }
    disarm(c);
    hap("tick");
    c.armed = b;
    b.classList.add("arm");
    b._t.textContent = again; b._s.textContent = "or wait to cancel"; b._s.hidden = false;
    c.armT = setTimeout(() => disarm(c), CONFIRM_MS);
  };
  const cancel = el("button", "pm-cancel", "Cancel");
  cancel.type = "button";
  cancel.onclick = () => close();
  root.append(
    button("pm-off", "power", "Power off", "", (b) => arm(b, "poweroff", "Tap again to power off")),
    button("pm-restart", "restart", "Restart", "", (b) => arm(b, "restart", "Tap again to restart")),
    // The shared Emergency screen (emergency.js, passcode lane #66: Medical ID, contacts, a fresh position, the light,
    // Flash SOS) when it is loaded; the panel below is the fallback.
    button("pm-em", "emergency", "Emergency", "No SIM: what this phone can do", () => {
      disarm(c);
      if (window.phoneEmergency && typeof window.phoneEmergency.open === "function") { close(); window.phoneEmergency.open({ haptic: hap }); }
      else emergency(c);
    }),
    cancel);
  scrim.onclick = () => close();
  document.body.append(scrim, root);
  if (reduce()) scrim.style.transition = root.style.transition = "none";
  requestAnimationFrame(() => { if (cur === c) { scrim.classList.add("in"); root.classList.add("in"); } });
  hap("press");
  c.auto = setTimeout(() => { if (cur === c) close(); }, AUTO_CLOSE_MS);
  console.log("power-menu: shown");
}
function disarm(c) {
  clearTimeout(c.armT);
  const b = c.armed;
  c.armed = null;
  if (!b) return;
  b.classList.remove("arm");
  b._t.textContent = b._title; b._s.textContent = b._sub; b._s.hidden = !b._sub;
}

async function go(c, action) {
  if (cur !== c) return;
  clearTimeout(c.armT); clearTimeout(c.auto);
  hap("thud");
  const off = el("div", "", action === "restart" ? "Restarting" : "Powering off");
  off.id = "pm-off";
  document.body.append(off);
  requestAnimationFrame(() => off.classList.add("in"));
  const r = await post("/api/system/power", { action, nonce: c.nonce });
  if (r.ok) return;
  off.remove();
  disarm(c);
  const old = c.root.querySelector(".pm-note");
  if (old) old.remove();
  c.root.insertBefore(el("p", "pm-note", /power key/.test(r.error || "") ? "The menu was open too long. Hold the power key again."
    : "Could not " + (action === "restart" ? "restart" : "power off") + "."), c.root.lastChild);
  hap("error");
}

// Emergency without a SIM: say so plainly, show where the phone is (the last fix; Locate asks the GPS for a new one)
// and keep the flashlight one tap away.
async function emergency(c) {
  const p = el("div", "pm-panel");
  p.append(el("h2", "", "Emergency"),
    el("p", "", "This phone has no SIM card, so it cannot call emergency services. Ask someone nearby to call, or use another phone (911 in the US, 112 in Europe)."));
  const loc = el("div", "pm-loc", "Finding the last known position...");
  const row = el("div", "pm-row");
  const locate = el("button", "", "Locate"), light = el("button", "", "Flashlight");
  locate.type = light.type = "button";
  row.append(locate, light);
  p.append(loc, row);
  const back = el("button", "pm-cancel", "Back");
  back.type = "button";
  const kids = [...c.root.children];
  back.onclick = () => { hap("tick"); p.remove(); back.remove(); for (const k of kids) k.hidden = false; };
  for (const k of kids) k.hidden = true;
  c.root.append(p, back);
  clearTimeout(c.auto);
  c.auto = setTimeout(() => { if (cur === c) close(); }, 5 * 60000);      // longer: someone may be reading it out
  const fmt = (f) => f && Number.isFinite(f.lat) ? f.lat.toFixed(5) + ", " + f.lon.toFixed(5) + (f.accuracy_m ? "\nwithin about " + Math.round(f.accuracy_m) + " m" : "")
    + (f.ageS > 120 ? ", " + Math.round(f.ageS / 60) + " min ago" : "") : null;
  const showLoc = async () => {
    try {
      const s = await fetch("/api/location").then((r) => r.json());
      // On the lock screen (lock.html, html.locker) only a fix from the last 2 minutes shows, never the last known
      // position: whoever holds a locked phone must not read where the owner was (passcode lane, 2026-11-06). Locate
      // still works there, since it shows only where the phone is now.
      const locked = document.documentElement.classList.contains("locker");
      // "fix" has no age and stays after the GPS stops; "last" carries ageS (security review #68, issue #1016, as
      // emergency.js): on the lock screen only a "last" of 2 minutes or less shows.
      const fresh = (f) => f && Number.isFinite(f.lat) && Number.isFinite(f.ageS) && f.ageS <= 120 ? f : null;
      loc.textContent = !s.enabled ? "Location is off (Settings, Location)."
        : (locked ? fmt(fresh(s.last)) : fmt(s.last) || fmt(s.fix)) || "No position yet. Tap Locate.";
    } catch (e) { loc.textContent = "Position unavailable."; }
  };
  showLoc();
  locate.onclick = async () => { hap("tick"); loc.textContent = "Locating, up to a minute outdoors..."; await post("/api/location/fix", { wait: 60000 }); showLoc(); };
  let on = false;
  try { const k = await fetch("/api/controls").then((r) => r.json()); on = !!(k.flashlight && k.flashlight.on); } catch (e) { /* none */ }
  light.classList.toggle("on", on);
  light.onclick = async () => {
    on = !on; hap("click"); light.classList.toggle("on", on);
    const r = await post("/api/controls/flashlight", { on });
    if (!r || r.ok === false) { on = !on; light.classList.toggle("on", on); }
  };
}

function close(fromServer) {
  const c = cur;
  if (!c) return;
  cur = null;
  clearTimeout(c.auto); clearTimeout(c.armT);
  if (!fromServer) post("/api/system/power-menu/close");
  const end = () => { c.scrim.remove(); c.root.remove(); if (!cur && ov()) ov().claim(CLAIM, false); };
  if (reduce()) end();
  else { c.scrim.classList.remove("in"); c.root.classList.remove("in"); setTimeout(end, 220); }
}
function onEvent(ev) {
  if (ev.type === "power-menu") {
    // the nonce is not on the event stream (security review #68): this page asks for it
    if (ev.open) post("/api/system/power-menu/nonce").then((r) => { if (r && r.ok && r.nonce) show(r.nonce); else console.log("power menu: no nonce (" + ((r && r.error) || "no answer") + ")"); });
    else if (ev.failed) { const o = document.getElementById("pm-off"); if (o) o.remove(); }
    else if (ev.closed && !ev.action) close(true);
  } else if (ev.type === "lock" && cur) close();
}
if (window.phoneCC) window.phoneCC.onEvent(onEvent);
else window.addEventListener("phonecc", () => window.phoneCC.onEvent(onEvent), { once: true });
// For lock.html (no phoneCC: it passes its own events) and tests.
window.phonePowerMenu = { show, close: () => close(), event: onEvent };
