// The Emergency screen (passcode lane, board #66, parity row A14; server side shell/medical.mjs, docs/SECURITY.md
// "Emergency"). One screen for the lock page (the passcode keys' Emergency button, and Emergency SOS: the power key
// pressed 5 times) and, if the ui lane wants it, the power menu's Emergency button on the overlay page:
//   window.phoneEmergency.open({sos, haptic, toast})   window.phoneEmergency.close()
// It says first and plainly that this phone cannot call 911 or any emergency number (no SIM; never claim otherwise).
// Then what can help: the Medical ID (only if the owner set it and allowed it on the lock screen; the server decides),
// the emergency contacts' numbers for a helper to dial on their own phone, where the phone is now (a fix from the last
// 2 minutes only, never an older position: it could be the owner's home), the flashlight and a flashing SOS in Morse.
// No SVG (owner's rule); fixed high-contrast colours, as the camera and the call screen, whatever the theme.

const CSS = `
.em { position: fixed; inset: 0; z-index: 80; background: #140f0f; color: #fff; display: flex; flex-direction: column; opacity: 0; transition: opacity 160ms ease; font-size: calc(16px * var(--t, 1)); }
.em.in { opacity: 1; }
.em-head { display: flex; align-items: center; justify-content: space-between; padding: calc(44px * var(--u, 1)) calc(18px * var(--u, 1)) calc(8px * var(--u, 1)); }
.em-head h1 { margin: 0; font-size: calc(28px * var(--t, 1)); font-weight: 700; }
.em-head h1.sos { color: #ff6961; }
.em-btn { min-height: 44px; padding: 0 calc(16px * var(--u, 1)); border-radius: 999px; border: 0; background: rgba(255,255,255,0.14); color: #fff; font: inherit; font-size: calc(15px * var(--t, 1)); font-weight: 600; }
.em-btn.on { background: #fff; color: #140f0f; }
.em-btn.red.on { background: #ff453a; color: #fff; }
.em-body { flex: 1; min-height: 0; overflow-y: auto; padding: 0 calc(16px * var(--u, 1)) calc(28px * var(--u, 1)); display: flex; flex-direction: column; gap: calc(12px * var(--u, 1)); }
.em-card { background: rgba(255,255,255,0.07); border: 1px solid rgba(255,255,255,0.12); border-radius: calc(18px * var(--u, 1)); padding: calc(14px * var(--u, 1)) calc(16px * var(--u, 1)); }
.em-card h2 { margin: 0 0 calc(6px * var(--u, 1)); font-size: calc(17px * var(--t, 1)); font-weight: 700; }
.em-card p { margin: 0; color: rgba(255,255,255,0.86); line-height: 1.45; }
.em-nocall { background: rgba(255,69,58,0.16); border-color: rgba(255,69,58,0.55); }
.em-nocall h2 { color: #ff8a80; }
.em-mid h2 { color: #ff6961; }
.em-mid .em-who { font-size: calc(20px * var(--t, 1)); font-weight: 700; margin-bottom: calc(6px * var(--u, 1)); }
.em-row { display: grid; grid-template-columns: minmax(6.5em, auto) 1fr; gap: 2px calc(12px * var(--u, 1)); padding: calc(6px * var(--u, 1)) 0; border-top: 1px solid rgba(255,255,255,0.10); }
.em-row:first-of-type { border-top: 0; }
.em-row span { color: rgba(255,255,255,0.65); font-size: calc(14px * var(--t, 1)); }
.em-row b { font-weight: 600; white-space: pre-wrap; word-break: break-word; }
.em-contact { display: flex; flex-direction: column; padding: calc(8px * var(--u, 1)) 0; border-top: 1px solid rgba(255,255,255,0.10); }
.em-contact:first-of-type { border-top: 0; }
.em-contact span { color: rgba(255,255,255,0.7); font-size: calc(14px * var(--t, 1)); }
.em-contact b { font-size: calc(24px * var(--t, 1)); font-weight: 700; letter-spacing: .02em; font-variant-numeric: tabular-nums; user-select: text; -webkit-user-select: text; }
.em-loc { font: 600 calc(18px * var(--t, 1)) / 1.45 ui-monospace, Menlo, monospace; white-space: pre-line; user-select: text; -webkit-user-select: text; margin: calc(4px * var(--u, 1)) 0 calc(10px * var(--u, 1)); }
.em-acts { display: flex; flex-wrap: wrap; gap: calc(10px * var(--u, 1)); }
.em-acts .em-btn { flex: 1; min-width: 40%; min-height: 52px; }
.em-note { color: rgba(255,255,255,0.6); font-size: calc(13.5px * var(--t, 1)); line-height: 1.4; }
.em-loc.plain { font-family: inherit; font-weight: 500; font-size: calc(16px * var(--t, 1)); }
`;

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const getJSON = (p) => fetch(p).then((r) => r.json());
const postJSON = (p, b) => fetch(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b || {}) }).then((r) => r.json()).catch(() => ({ ok: false }));
let style = null, cur = null;      // {el, sosOn, sosT, light, opts}

const NO_CALLS = "This phone has no SIM card, so it cannot call 911 or any emergency number.";
const FIELDS = [["conditions", "Conditions"], ["allergies", "Allergies"], ["medications", "Medications"], ["blood", "Blood type"], ["donor", "Organ donor"],
  ["height", "Height"], ["weight", "Weight"], ["language", "Language"], ["notes", "Notes"]];

function open(opts = {}) {
  const hap = (p) => { try { if (opts.haptic) opts.haptic(p); } catch (e) { /* none */ } };
  if (cur) { if (opts.sos) cur.el.querySelector("h1").classList.add("sos"); return; }
  if (!style) { style = el("style"); style.textContent = CSS; document.head.append(style); }
  const box = el("section", "em");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "Emergency");
  box.addEventListener("pointerdown", (e) => e.stopPropagation());
  const head = el("div", "em-head");
  const h1 = el("h1", opts.sos ? "sos" : "", opts.sos ? "Emergency SOS" : "Emergency");
  const close = el("button", "em-btn", "Close");
  close.type = "button";
  close.onclick = () => { hap("tick"); closeIt(); };
  head.append(h1, close);
  const body = el("div", "em-body");
  // 1. what does not work, first
  const nc = el("div", "em-card em-nocall");
  const AFTER = " Ask someone nearby to call, or use another phone: 911 in the US and Canada, 112 in Europe, 999 in the UK, 000 in Australia.";
  const ncText = el("p", "", NO_CALLS + AFTER);
  nc.append(el("h2", "", "No emergency calls from this phone"), ncText);
  body.append(nc);
  // 2. Medical ID and contacts (filled when the answer comes)
  const mid = el("div", "em-card em-mid");
  mid.hidden = true;
  const contacts = el("div", "em-card");
  contacts.hidden = true;
  body.append(mid, contacts);
  // 3. where the phone is now
  const where = el("div", "em-card");
  const loc = el("div", "em-loc", "Looking for a current position...");
  const locate = el("button", "em-btn", "Locate");
  locate.type = "button";
  where.append(el("h2", "", "Where this phone is"), loc, locate, el("p", "em-note", "Read these numbers to whoever is calling for help. Only a position from the last 2 minutes is shown."));
  body.append(where);
  // 4. light
  const acts = el("div", "em-card");
  const row = el("div", "em-acts");
  const light = el("button", "em-btn", "Flashlight");
  const sos = el("button", "em-btn red", "Flash SOS");
  light.type = sos.type = "button";
  row.append(light, sos);
  acts.append(el("h2", "", "Light"), row, el("p", "em-note", "Flash SOS blinks the flashlight in Morse code (three short, three long, three short) until you stop it or close this screen."));
  body.append(acts);
  box.append(head, body);
  document.body.append(box);
  cur = { el: box, sosOn: false, sosT: 0, light: false, opts };
  requestAnimationFrame(() => box.classList.add("in"));
  hap(opts.sos ? "warning" : "tap");

  getJSON("/api/emergency").then((r) => {
    if (!cur || cur.el !== box || !r) return;
    if (r.why) ncText.textContent = r.why + AFTER;      // the server's reason is true for the SIM state (no SIM, or no call sound)
    const c = r.card;
    if (c) {
      mid.hidden = false;
      mid.append(el("h2", "", "Medical ID"));
      if (c.name || c.birth) mid.append(el("div", "em-who", [c.name, c.age != null ? c.age + " years" : "", c.birth ? "born " + c.birth : ""].filter(Boolean).join(", ")));
      for (const [k, label] of FIELDS) if (c[k]) { const rw = el("div", "em-row"); rw.append(el("span", "", label), el("b", "", k === "donor" ? (c[k] === "yes" ? "Yes" : "No") : c[k])); mid.append(rw); }
      if (c.contacts && c.contacts.length) {
        contacts.hidden = false;
        contacts.append(el("h2", "", "Emergency contacts"));
        for (const x of c.contacts) { const ct = el("div", "em-contact"); ct.append(el("span", "", x.name + (x.relation ? " (" + x.relation + ")" : "")), el("b", "", x.phone)); contacts.append(ct); }
        contacts.append(el("p", "em-note", "Call them from another phone. This phone cannot place the call."));
      }
    } else if (r.set && !r.showWhenLocked) {
      mid.hidden = false;
      mid.append(el("h2", "", "Medical ID"), el("p", "", "The owner keeps their Medical ID off the lock screen."));
    }
  }).catch(() => {});
  const showLoc = async () => {
    try {
      const s = await getJSON("/api/location");
      // /api/location's "fix" has no age and stays after the GPS stops; "last" carries ageS (review #68): only a fix from
      // the last 2 minutes shows, so an old position (the owner's home) never does.
      const L = s && s.last;
      const f = L && Number.isFinite(L.lat) && Number.isFinite(L.ageS) && L.ageS <= 120 ? L : null;
      loc.classList.toggle("plain", !f);
      if (!s || s.enabled === false) loc.textContent = "Location is off on this phone.";
      else if (!f) loc.textContent = "No current position. Tap Locate (up to a minute outdoors).";
      else loc.textContent = f.lat.toFixed(5) + ", " + f.lon.toFixed(5) + (f.accuracy_m ? "\nwithin about " + Math.round(f.accuracy_m) + " m" : "");
    } catch (e) { loc.textContent = "Position unavailable."; }
  };
  showLoc();
  locate.onclick = async () => { hap("tick"); locate.disabled = true; loc.textContent = "Locating, up to a minute outdoors..."; await postJSON("/api/location/fix", { wait: 60000 }); locate.disabled = false; if (cur && cur.el === box) showLoc(); };
  getJSON("/api/controls").then((k) => { if (!cur || cur.el !== box) return; if (!k || !k.flashlight) { light.disabled = sos.disabled = true; return; } cur.light = !!k.flashlight.on; light.classList.toggle("on", cur.light); }).catch(() => {});
  light.onclick = async () => {
    if (!cur) return;
    stopSos();
    cur.light = !cur.light; hap("click"); light.classList.toggle("on", cur.light);
    const r = await postJSON("/api/controls/flashlight", { on: cur.light });
    if (!r || r.ok === false) { cur.light = !cur.light; light.classList.toggle("on", cur.light); }
  };
  sos.onclick = () => { if (!cur) return; hap("click"); if (cur.sosOn) stopSos(); else startSos(); };
}
// Morse SOS: a unit of 220 ms; dot 1 on, dash 3 on, 1 off between signals, 3 between letters, 7 before repeating.
const UNIT = 220;
const SOS_STEPS = (() => { const s = []; const sig = (on) => { s.push([true, on]); s.push([false, 1]); };
  for (const letter of ["...", "---", "..."]) { for (const c of letter) sig(c === "." ? 1 : 3); s[s.length - 1][1] = 3; } s[s.length - 1][1] = 7; return s; })();
function startSos() {
  const c = cur;
  c.sosOn = true;
  c.el.querySelector(".em-btn.red").classList.add("on");
  c.el.querySelector(".em-acts .em-btn").classList.remove("on");
  let i = 0;
  const step = () => {
    if (!cur || cur !== c || !c.sosOn) return;
    const [on, units] = SOS_STEPS[i % SOS_STEPS.length];
    i++;
    postJSON("/api/controls/flashlight", { on });
    c.sosT = setTimeout(step, units * UNIT);
  };
  step();
}
function stopSos() {
  if (!cur || !cur.sosOn) return;
  cur.sosOn = false;
  clearTimeout(cur.sosT);
  const b = cur.el.querySelector(".em-btn.red");
  if (b) b.classList.remove("on");
  postJSON("/api/controls/flashlight", { on: false });
}
function closeIt() {
  if (!cur) return;
  stopSos();
  const c = cur;
  cur = null;
  c.el.classList.remove("in");
  setTimeout(() => c.el.remove(), 180);
  try { if (c.opts.onClose) c.opts.onClose(); } catch (e) { /* none */ }
}
export const SOS_PATTERN = SOS_STEPS;
export function openEmergency(opts) { open(opts); }
export function closeEmergency() { closeIt(); }
export const emergencyOpen = () => !!cur;
window.phoneEmergency = { open, close: closeIt, isOpen: () => !!cur };
