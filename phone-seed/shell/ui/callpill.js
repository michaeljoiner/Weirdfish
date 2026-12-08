// The green call pill on the home page status bar (iOS): while a call runs (shell/calls.mjs) the clock turns into a
// green pill with the call's timer; a tap opens the Phone app's call screen. The native status bar over apps does the
// same in phone-shell.py (StatusBar, $XDG_RUNTIME_DIR/phone-call). Loaded by index.html next to screenrec.js.

const time = document.getElementById("sb-time");

if (time) {
  const style = document.createElement("style");
  style.textContent = `#sb-call { display: none; background: #30d158; color: #fff; border-radius: var(--radius-pill); padding: 0 calc(8px * var(--u));
    margin-left: calc(-8px * var(--u)); font-variant-numeric: tabular-nums; font: inherit; border: 0; }
  #statusbar.in-call #sb-call { display: inline-block; } #statusbar.in-call #sb-time { display: none; }`;
  document.head.append(style);
  const pill = document.createElement("button");
  pill.id = "sb-call";
  pill.type = "button";
  pill.setAttribute("aria-label", "Return to the call");
  time.before(pill);
  const bar = document.getElementById("statusbar");
  let tick = 0, call = null;
  const text = () => {
    if (!call) return "";
    if (call.state !== "active" || !call.connectedAt) return call.state === "held" ? "On hold" : "Call";
    const s = Math.max(0, Math.round((Date.now() - call.connectedAt) / 1000));
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  };
  const paint = (s) => {
    call = (s && s.active) || null;
    clearInterval(tick);
    bar.classList.toggle("in-call", !!call);
    pill.textContent = text();
    if (call && !document.hidden) tick = setInterval(() => { pill.textContent = text(); }, 1000);
  };
  const load = () => fetch("/api/calls").then((r) => r.json()).then(paint).catch(() => {});
  load();
  window.addEventListener("phone-event", (e) => { if (e.detail && e.detail.type === "call") paint(e.detail); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) clearInterval(tick); else load(); });
  pill.addEventListener("click", (e) => {
    e.stopPropagation();
    fetch("/api/calls/show", { method: "POST", body: "{}" }).catch(() => {});
  });
}
