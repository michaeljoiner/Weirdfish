// Screen recording indicator on the home page status bar: the clock turns into a red pill while
// bin/screenrec runs; a tap on it stops the recording. State from GET /api/screenrec and the
// `screenrec` event. Loaded by index.html next to trays.js; app.js is untouched.

const time = document.getElementById("sb-time");

if (time) {
  const style = document.createElement("style");
  style.textContent = `#sb-time.rec { background: #E5484D; color: #fff; border-radius: var(--radius-pill); padding: 0 calc(8px * var(--u)); margin-left: calc(-8px * var(--u)); }`;
  document.head.append(style);
  const paint = (s) => { time.classList.toggle("rec", !!(s && s.on)); time.title = s && s.on ? "Recording, tap to stop" : ""; };
  const load = () => fetch("/api/screenrec").then((r) => r.json()).then(paint).catch(() => {});
  load();
  // Events arrive through app.js (one stream for the whole page), as "phone-event".
  window.addEventListener("phone-event", (e) => { if (e.detail && e.detail.type === "screenrec") paint(e.detail); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
  time.addEventListener("click", () => {
    if (!time.classList.contains("rec")) return;
    fetch("/api/screenrec", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on: false }) }).catch(() => {});
  });
}
