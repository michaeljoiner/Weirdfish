// Speak Screen controller (#193) on the overlay page (shell/ui/overlay.html), so it shows above any app while the phone
// reads the screen aloud (shell/speakscreen.mjs). One small bar near the bottom: back a sentence, pause and play,
// forward a sentence, speed (taps go 1x, 1.25x, 1.5x, 1.75x, 2x, 0.75x) and close; a thin line under the buttons shows
// how far it has read. It holds only its own box as input (window.phoneOverlay.float); the app below keeps working.
// Event {type:"speak", state, i, n, speed, error?}: loading and reading and paused show it, error shows the reason for
// a moment, done and idle take it away. While a call or an alarm holds the reading (held, #196) it is not drawn
// either: it would sit over the Answer and Decline or Stop and Snooze buttons; it comes back, paused, when that is over
// and the reading goes on by itself. Idle cost: none (no timers while it is not shown).

const $ = (id) => document.getElementById(id);
const post = (p, b) => fetch(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b || {}) }).then((r) => r.json()).catch(() => ({ ok: false }));
const getj = (p) => fetch(p).then((r) => r.json()).catch(() => ({ ok: false }));
const ov = () => window.phoneOverlay;
const hap = (p) => { try { window.phoneCC && window.phoneCC.hap(p); } catch (e) { /* no haptics */ } };
const reduce = () => document.documentElement.dataset.rm === "1" || matchMedia("(prefers-reduced-motion: reduce)").matches;

const SVG = (d) => '<svg viewBox="0 0 24 24">' + d + "</svg>";
const IC = {
  back: SVG('<path d="M11.5 7l-6 5 6 5zM19 7l-6 5 6 5z" class="f"/>'),
  fwd: SVG('<path d="M12.5 7l6 5-6 5zM5 7l6 5-6 5z" class="f"/>'),
  play: SVG('<path d="M8 5.5v13l10.5-6.5z" class="f"/>'),
  pause: SVG('<rect x="6.5" y="5.5" width="3.8" height="13" rx="1" class="f"/><rect x="13.7" y="5.5" width="3.8" height="13" rx="1" class="f"/>'),
  close: SVG('<path d="M7 7l10 10M17 7L7 17"/>'),
};
const NEXT_SPEED = { 0.75: 1, 1: 1.25, 1.25: 1.5, 1.5: 1.75, 1.75: 2, 2: 0.75 };
const fmtSpeed = (v) => (v === 1 ? "1" : String(v).replace(/^0/, "")) + "×";

const CSS = `
#speak-ctl { position: fixed; left: 50%; bottom: calc(96px * var(--u)); transform: translateX(-50%); z-index: 60; box-sizing: border-box;
  display: flex; flex-direction: column; padding: calc(6px * var(--u)) calc(8px * var(--u)) calc(5px * var(--u)); border-radius: calc(26px * var(--u));
  background: var(--surface-2); border: 1px solid var(--border-2); color: var(--text); touch-action: manipulation;
  box-shadow: 0 calc(8px * var(--u)) calc(28px * var(--u)) color-mix(in srgb, var(--bg-outer, #000) 70%, transparent); }
#speak-ctl.in { animation: speak-in 260ms cubic-bezier(0.2, 0.9, 0.25, 1); }
@keyframes speak-in { from { opacity: 0; transform: translateX(-50%) translateY(calc(16px * var(--u))) scale(0.96); } }
#speak-ctl .sk-row { display: flex; align-items: center; gap: calc(2px * var(--u)); }
#speak-ctl button { width: calc(48px * var(--u)); height: calc(48px * var(--u)); padding: calc(12px * var(--u)); border: 0; border-radius: 50%;
  background: none; color: inherit; font: inherit; display: flex; align-items: center; justify-content: center; }
#speak-ctl button:active { background: var(--surface-3, var(--border)); }
#speak-ctl button:disabled { opacity: 0.35; }
#speak-ctl button.sk-main { background: var(--accent); color: var(--accent-text); }
#speak-ctl button.sk-speed { width: calc(56px * var(--u)); padding: 0; font-size: calc(15px * var(--t)); font-weight: 600; font-variant-numeric: tabular-nums; }
#speak-ctl svg { display: block; width: 100%; height: 100%; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
#speak-ctl svg .f { fill: currentColor; stroke: none; }
#speak-ctl .sk-bar { height: calc(3px * var(--u)); margin: calc(3px * var(--u)) calc(16px * var(--u)) 0; border-radius: 2px; background: var(--border-2); overflow: hidden; }
#speak-ctl .sk-bar i { display: block; height: 100%; width: 0; background: var(--accent); transition: width 240ms linear; }
#speak-ctl .sk-msg { display: none; min-height: calc(48px * var(--u)); padding: 0 calc(16px * var(--u)); align-items: center; font-size: calc(14.5px * var(--t)); }
#speak-ctl.err .sk-row, #speak-ctl.err .sk-bar { display: none; }
#speak-ctl.err .sk-msg { display: flex; }
#speak-ctl.loading .sk-main { animation: speak-wait 1s ease-in-out infinite alternate; }
@keyframes speak-wait { to { opacity: 0.45; } }
html[data-rm="1"] #speak-ctl.in, html[data-rm="1"] #speak-ctl.loading .sk-main { animation: none; }
`;

let box = null, st = { state: "idle" };

function button(cls, label, html, fn) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = cls;
  b.setAttribute("aria-label", label);
  b.innerHTML = html;
  b.onclick = (e) => { e.stopPropagation(); hap("tick"); fn(); };
  return b;
}

function build() {
  if (!$("speak-css")) { const s = document.createElement("style"); s.id = "speak-css"; s.textContent = CSS; document.head.append(s); }
  box = document.createElement("div");
  box.id = "speak-ctl";
  box.setAttribute("role", "toolbar");
  box.setAttribute("aria-label", "Speak Screen");
  const row = document.createElement("div");
  row.className = "sk-row";
  row.append(
    button("sk-back", "Back", IC.back, () => post("/api/speak/skip", { by: -1 })),
    button("sk-main", "Pause", IC.pause, () => post("/api/speak/toggle")),
    button("sk-fwd", "Forward", IC.fwd, () => post("/api/speak/skip", { by: 1 })),
    button("sk-speed", "Speed", fmtSpeed(1), () => post("/api/speak/speed", { speed: NEXT_SPEED[st.speed] || 1 })),
    button("sk-close", "Stop reading", IC.close, () => post("/api/speak/stop")),
  );
  const bar = document.createElement("div");
  bar.className = "sk-bar";
  bar.append(document.createElement("i"));
  const msg = document.createElement("div");
  msg.className = "sk-msg";
  msg.setAttribute("role", "status");
  box.append(row, bar, msg);
  document.body.append(box);
  if (!reduce()) { box.classList.add("in"); setTimeout(() => box && box.classList.remove("in"), 300); }
  if (ov()) ov().float("speak", box);
}

function drop() {
  if (!box) return;
  const b = box;
  box = null;
  b.remove();
  if (ov()) ov().float("speak", null);
}

function paint() {
  const s = st.state;
  if (s === "idle" || s === "done" || !s || st.held || (ov() && ov().locked && ov().locked())) { drop(); return; }
  const fresh = !box;
  if (fresh) build();
  const reading = s === "reading", wasErr = box.classList.contains("err");
  box.classList.toggle("loading", s === "loading");
  box.classList.toggle("err", s === "error");
  box.querySelector(".sk-msg").textContent = s === "error" ? st.error || "Couldn't read this screen" : "";
  const main = box.querySelector(".sk-main");
  main.innerHTML = reading || s === "loading" ? IC.pause : IC.play;
  main.setAttribute("aria-label", reading || s === "loading" ? "Pause" : "Play");
  main.disabled = s === "loading";
  box.querySelector(".sk-back").disabled = s === "loading" || !st.n;
  box.querySelector(".sk-fwd").disabled = s === "loading" || !st.n;
  box.querySelector(".sk-speed").textContent = fmtSpeed(st.speed || 1);
  box.querySelector(".sk-bar i").style.width = st.n ? Math.round(((st.i || 0) + (reading ? 0.5 : 0)) / st.n * 100) + "%" : "0%";
  // the error swaps the buttons for a line of text: the box changed size, so its input rectangle too
  if (!fresh && wasErr !== (s === "error") && ov()) ov().float("speak", box);
}

function onEvent(ev) {
  if (!ev) return;
  if (ev.type === "speak") { const was = st.state; st = ev; if (was !== ev.state || box || ev.state !== "idle") paint(); return; }
  if (ev.type === "lock") drop();
}
if (window.phoneCC) window.phoneCC.onEvent(onEvent);
else window.addEventListener("phonecc", () => window.phoneCC.onEvent(onEvent), { once: true });
// a reading already going when the overlay page (re)loads
getj("/api/speak").then((r) => { if (r && r.ok && r.state && r.state !== "idle") { st = r; paint(); } });
window.phoneSpeak = { state: () => st, event: onEvent };
