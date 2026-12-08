// Control center tile for screen recording (bin/screenrec). Uses the tile hook of overlay.js
// (window.phoneCC.addTile; see docs/SHELL.md). Tap: closes the tray and starts recording after
// it has slid away; tap again: stops and saves to ~/Videos. Reads `recording` from
// GET /api/controls and follows the `screenrec` event.

const REC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4" fill="currentColor" stroke="none"/></svg>';

function post(path, body) {
  return fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
    .then((r) => r.json()).catch(() => ({ ok: false }));
}

function install(cc) {
  const on = (c) => !!(c && c.recording && c.recording.on);
  cc.addTile("record", {
    icon: REC, label: "Record",
    on, sub: (c) => (on(c) ? "Recording" : "Off"),
    tap: (c) => {
      cc.hap("click");
      if (on(c)) {
        cc.set({ recording: { on: false } });
        post("/api/screenrec", { on: false });
      } else {
        cc.closeTray();
        post("/api/screenrec", { on: true, delay: 600 });     // after the tray has closed
      }
    },
  });
  cc.onEvent((ev) => { if (ev.type === "screenrec") cc.set({ recording: { on: !!ev.on, since: ev.since, file: ev.file } }); });
}

if (window.phoneCC) install(window.phoneCC);
else window.addEventListener("phonecc", () => install(window.phoneCC), { once: true });
