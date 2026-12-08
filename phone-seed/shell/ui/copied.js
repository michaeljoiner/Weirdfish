// Copied chip (#197) on the overlay page (shell/ui/overlay.html): when something is copied while the keyboard is hidden,
// phone-osk tells the server (POST /api/clipboard/copied) and a small pill near the bottom says "Copied" with the first
// line of it, for 2.5 s (Android 13's clipboard overlay). A password manager's copy shows dots, never the text. With the
// keyboard shown its strip shows the copy instead, so nothing comes here. Tapping the pill hides it at once.
// Event {type:"clipboard", preview, sensitive}. Idle cost: none (one timer while it is shown).

const $ = (id) => document.getElementById(id);
const ov = () => window.phoneOverlay;
const reduce = () => document.documentElement.dataset.rm === "1" || matchMedia("(prefers-reduced-motion: reduce)").matches;
const SHOW_MS = 2500;

const CSS = `
#copied-chip { position: fixed; left: 50%; bottom: calc(40px * var(--u)); transform: translateX(-50%); z-index: 59; box-sizing: border-box;
  display: flex; align-items: center; gap: calc(8px * var(--u)); max-width: calc(100vw - 32px); min-height: calc(44px * var(--u));
  padding: calc(8px * var(--u)) calc(16px * var(--u)) calc(8px * var(--u)) calc(12px * var(--u)); border-radius: calc(22px * var(--u));
  background: var(--surface-2); border: 1px solid var(--border-2); color: var(--text); font-size: calc(14.5px * var(--t));
  box-shadow: 0 calc(6px * var(--u)) calc(22px * var(--u)) color-mix(in srgb, var(--bg-outer, #000) 60%, transparent);
  transition: opacity 180ms ease, transform 180ms ease; }
#copied-chip.in { animation: copied-in 220ms cubic-bezier(0.2, 0.9, 0.25, 1); }
#copied-chip.out { opacity: 0; transform: translateX(-50%) translateY(calc(8px * var(--u))); }
@keyframes copied-in { from { opacity: 0; transform: translateX(-50%) translateY(calc(12px * var(--u))) scale(0.96); } }
#copied-chip svg { flex: none; width: calc(18px * var(--u)); height: calc(18px * var(--u)); fill: none; stroke: currentColor; stroke-width: 2;
  stroke-linecap: round; stroke-linejoin: round; color: var(--accent); }
#copied-chip b { flex: none; font-weight: 600; }
#copied-chip span { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--text-dim, var(--text)); }
#copied-chip span.dots { letter-spacing: 0.15em; }
html[data-rm="1"] #copied-chip.in { animation: none; }
html[data-rm="1"] #copied-chip { transition: none; }
`;
const ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2.5"/><path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/></svg>';

let box = null, timer = 0;

function drop() {
  clearTimeout(timer);
  timer = 0;
  if (!box) return;
  const b = box;
  box = null;
  b.remove();
  if (ov()) ov().float("copied", null);
}

function hide() {
  if (!box || reduce()) { drop(); return; }
  box.classList.add("out");
  clearTimeout(timer);
  timer = setTimeout(drop, 200);
}

export function show(ev) {
  if (ov() && ov().locked && ov().locked()) return;
  if (!$("copied-css")) { const s = document.createElement("style"); s.id = "copied-css"; s.textContent = CSS; document.head.append(s); }
  const fresh = !box;
  if (fresh) {
    box = document.createElement("div");
    box.id = "copied-chip";
    box.setAttribute("role", "status");
    box.onclick = (e) => { e.stopPropagation(); hide(); };
    document.body.append(box);
  }
  box.classList.remove("out");
  box.innerHTML = ICON + "<b>Copied</b>";
  const t = document.createElement("span");
  if (ev.sensitive) { t.className = "dots"; t.textContent = "••••••"; t.setAttribute("aria-label", "hidden"); }
  else t.textContent = ev.preview || "";
  if (t.textContent) box.append(t);
  if (fresh && !reduce()) { box.classList.add("in"); setTimeout(() => box && box.classList.remove("in"), 260); }
  if (ov()) ov().float("copied", box);    // maps the overlay and makes the pill tappable; the app keeps the rest
  clearTimeout(timer);
  timer = setTimeout(hide, SHOW_MS);
}

function onEvent(ev) {
  if (!ev) return;
  if (ev.type === "clipboard") show(ev);
  else if (ev.type === "lock") drop();
}
if (window.phoneCC) window.phoneCC.onEvent(onEvent);
else window.addEventListener("phonecc", () => window.phoneCC.onEvent(onEvent), { once: true });
window.phoneCopied = { show, hide: drop };
