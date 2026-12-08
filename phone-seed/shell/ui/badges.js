// Counts on Home icons for web apps (owner 2026-11-25; shell/badges.mjs has the rules): what the app set with the
// Badging API, else the number of its notifications still in the notification center. GET /api/badges gives
// {badges: {<app id>: n}}; the server's {type: "badges"} event carries the same after an app's badge call, and
// notification events make this module ask again. Each tile (button.app, built by app.js makeTile, whose _app.key is
// the app's id) gets a small red count at the top right of its icon, a child of the tile like the edit mode's minus.
// Idle cost: none. The tile observer runs only while at least one count is shown; no timers.

const style = document.createElement("style");
style.textContent = `
.app > .n-badge { position: absolute; z-index: 1; top: calc(-5px * var(--u)); left: calc(50% + var(--ic) / 2 - 15px * var(--u));
  min-width: calc(20px * var(--u)); height: calc(20px * var(--u)); padding: 0 calc(5px * var(--u)); box-sizing: border-box;
  border-radius: calc(10px * var(--u)); background: var(--danger, #e5484d); color: #fff; font-size: calc(12px * var(--t)); font-weight: 700;
  line-height: calc(20px * var(--u)); text-align: center; pointer-events: none; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35); }
#track.editing .app > .n-badge { display: none; }
`;
document.head.append(style);

let counts = {};
let applyTimer = 0, askTimer = 0, watching = false;
const text = (n) => (n > 99 ? "99+" : String(n));

function apply() {
  for (const b of document.querySelectorAll("button.app")) {
    const item = b._app, id = item && (item.key || (item.app && item.app.id));
    const n = id ? counts[id] || 0 : 0;
    let s = b.querySelector(":scope > .n-badge");
    if (!n) { if (s) s.remove(); continue; }
    if (!s) { s = document.createElement("span"); s.className = "n-badge"; s.dataset.part = "app-badge"; b.append(s); }
    if (s.textContent !== text(n)) s.textContent = text(n);
  }
  watch(Object.keys(counts).length > 0);
}
// Tiles are rebuilt when pages change: put the counts back, but only while there is one to show.
const observer = new MutationObserver(() => { clearTimeout(applyTimer); applyTimer = setTimeout(apply, 150); });
function watch(on) {
  if (on === watching) return;
  watching = on;
  if (on) observer.observe(document.getElementById("track") || document.body, { childList: true, subtree: true });
  else observer.disconnect();
}
function ask() {
  clearTimeout(askTimer);
  askTimer = setTimeout(async () => {
    try { const r = await fetch("/api/badges").then((x) => x.json()); counts = (r && r.badges) || {}; } catch (e) { /* the server is restarting */ }
    apply();
  }, 300);
}
window.addEventListener("phone-event", (e) => {
  const ev = e.detail || {}, type = String(ev.type || "");
  if (type === "badges") { counts = ev.badges || {}; apply(); }
  else if (type.startsWith("notification") || type === "unlock") ask();
});
ask();
