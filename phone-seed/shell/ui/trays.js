// Home screen side of the notification center and control center.
// The trays are drawn by the overlay surface (shell/phone-overlay.py, overlay.html),
// which sits above the home screen and every app. This module adds what the home
// page itself needs:
//   - an unread count next to the clock
//   - a fallback pull-down on the status bar, in case the top-edge strip is not running
// Plain ES module. Events arrive through app.js's stream as "phone-event" (one EventSource per page).

const bar = document.getElementById("statusbar");

if (bar) {
  // Unread count after the clock (hidden at zero).
  const chip = document.createElement("span");
  chip.className = "sb-notif";
  chip.hidden = true;
  chip.setAttribute("aria-label", "Unread notifications");
  const left = bar.querySelector(".sb-left");
  if (left) left.append(chip);
  const paint = (s) => {
    const n = (s && s.count) || 0;          // notifications present, so a dismissal drops it at once
    chip.hidden = n < 1;
    chip.textContent = n > 99 ? "99+" : String(n);
  };
  const load = () => fetch("/api/notifications/state").then((r) => r.json()).then(paint).catch(() => {});
  load();
  // Events come through app.js's one stream ("phone-event"); a second EventSource here doubled every event's
  // wakeup and parse and held one of WebKit's 6 connections per host (until 2026-10-31). A stream that comes back
  // after a drop ("phone-events-open") may have missed changes, so the count is read again.
  window.addEventListener("phone-event", (e) => {
    const ev = e.detail;
    if (ev && (ev.type === "notification" || ev.type === "notification-closed" || ev.type === "notification-state")) paint(ev);
  });
  window.addEventListener("phone-events-open", load);

  // Pull down anywhere along the status bar: the one pull-down (quick settings and notifications).
  let g = null;
  bar.addEventListener("pointerdown", (e) => { g = { id: e.pointerId, x: e.clientX, y: e.clientY, done: false }; });
  bar.addEventListener("pointermove", (e) => {
    if (!g || g.done || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    if (dy > 36 && dy > Math.abs(dx)) {
      g.done = true;
      const which = "notifications";
      fetch("/api/tray", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ which }) }).catch(() => {});
    }
  });
  const end = () => { g = null; };
  bar.addEventListener("pointerup", end);
  bar.addEventListener("pointercancel", end);
}
