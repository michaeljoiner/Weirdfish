// Live activity pill on the home page status bar (ui lane, board #61; server side shell/activities.mjs). One compact pill
// beside the clock for the activity that matters most: a running timer (its countdown, orange), a Quick Share transfer
// (a progress ring, blue), else what is playing (three bars and the title). A call keeps its own green pill
// (callpill.js). A tap opens the app behind it. The countdown ticks once a second only while a timer shows and the page
// is visible; nothing runs otherwise. Loaded by index.html next to callpill.js.

const bar = document.getElementById("statusbar"), time = document.getElementById("sb-time");
if (bar && time) {
  const style = document.createElement("style");
  style.textContent = `
#sb-live { display: none; align-items: center; gap: calc(5px * var(--u)); height: calc(22px * var(--u)); margin-left: calc(8px * var(--u)); padding: 0 calc(8px * var(--u));
  border-radius: var(--radius-pill); border: 0; font: inherit; font-size: calc(13px * var(--t)); font-weight: 600; font-variant-numeric: tabular-nums; }
/* it may shrink to its icon: the bar keeps the camera hole clear (style.css --cut) */
#statusbar .sb-left > #sb-live { flex: 0 1 auto; min-width: calc(30px * var(--u)); max-width: 100%; }
#sb-live .t { min-width: 0; font: inherit; letter-spacing: normal; }   /* not style.css .t (mono 12 px, #1287): the pill's system face */
#sb-live.on { display: inline-flex; }
#sb-live { position: relative; }
#sb-live::before { content: ""; position: absolute; top: min(0px, calc(50% - 22px)); bottom: min(0px, calc(50% - 22px)); left: min(0px, calc(50% - 22px)); right: min(0px, calc(50% - 22px)); }   /* 44 px to touch */
#sb-live .t { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#statusbar #sb-live, #statusbar #sb-live .t { color: inherit; text-shadow: none; }      /* the bar's own text colour rules stay off the pill */
/* Solid fills: the bar sits on any wallpaper, and a tinted pill went unreadable on a bright one. */
#statusbar #sb-live.timer { background: #FF9F0A; color: #1C1205; }
#statusbar #sb-live.transfer { background: #0A84FF; color: #fff; }
#statusbar #sb-live.media { background: rgba(0, 0, 0, 0.42); color: #fff; font-weight: 500; }
#sb-live .ring { width: calc(12px * var(--u)); height: calc(12px * var(--u)); border-radius: 50%; flex: none;
  background: conic-gradient(currentColor calc(var(--p, 0) * 1turn), color-mix(in srgb, currentColor 28%, transparent) 0);
  -webkit-mask: radial-gradient(circle, transparent 45%, #000 47%); mask: radial-gradient(circle, transparent 45%, #000 47%); }
#sb-live .bars { display: inline-flex; align-items: flex-end; gap: 1.5px; height: calc(10px * var(--u)); flex: none; }
#sb-live .bars i { width: 2px; border-radius: 1px; background: currentColor; }
#sb-live .bars i:nth-child(1) { height: 55%; } #sb-live .bars i:nth-child(2) { height: 100%; } #sb-live .bars i:nth-child(3) { height: 70%; }
#statusbar.in-call #sb-live { display: none; }
`;
  document.head.append(style);
  const pill = document.createElement("button");
  pill.id = "sb-live";
  pill.type = "button";
  const after = document.getElementById("sb-weather") || time;
  after.after(pill);
  let items = [], tick = 0, shown = null;
  const fmt = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, "0");
    return h ? h + ":" + String(m).padStart(2, "0") + ":" + ss : m + ":" + ss;
  };
  const pick = () => items.find((x) => x.kind === "timer") || items.find((x) => x.kind === "transfer") || items.find((x) => x.kind === "media") || null;
  function paint() {
    const a = pick();
    shown = a;
    clearInterval(tick); tick = 0;
    pill.className = a ? "on " + a.kind : "";
    pill.textContent = "";
    if (!a) return;
    const t = document.createElement("span");
    t.className = "t";
    if (a.kind === "timer") {
      const upd = () => { t.textContent = a.paused ? fmt(a.remaining || 0) : fmt(a.end - Date.now()); };
      upd();
      if (!a.paused && !document.hidden) tick = setInterval(upd, 1000);
      pill.setAttribute("aria-label", (a.title || "Timer") + ", " + t.textContent + (a.paused ? ", paused" : " left"));
    } else if (a.kind === "transfer") {
      const r = document.createElement("i"); r.className = "ring"; r.style.setProperty("--p", String(a.progress || 0));
      pill.append(r);
      t.textContent = Math.round((a.progress || 0) * 100) + "%";
      pill.setAttribute("aria-label", a.title + ", " + t.textContent);
    } else {
      const b = document.createElement("span"); b.className = "bars"; b.append(document.createElement("i"), document.createElement("i"), document.createElement("i"));
      pill.append(b);
      t.textContent = a.title;
      pill.setAttribute("aria-label", "Playing " + a.title);
    }
    pill.append(t);
  }
  const APP = { timer: "clock", transfer: "share" };
  pill.onclick = () => {
    const a = shown;
    if (!a || !APP[a.kind]) return;
    fetch("/api/navigate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ view: "app", app: APP[a.kind] }) }).catch(() => {});
  };
  const load = () => fetch("/api/activities").then((r) => r.json()).then((r) => { items = (r && r.items) || []; paint(); }).catch(() => {});
  window.addEventListener("phone-event", (e) => { const ev = e.detail; if (ev && ev.type === "activities") { items = ev.items || []; paint(); } });
  document.addEventListener("visibilitychange", () => { if (document.hidden) { clearInterval(tick); tick = 0; } else paint(); });
  load();
}

// The agent's dot (pill1 lane, 2026-11-18; shell/runs.mjs, concept1.html): a 6 px dot right of the clock while an agent
// run is live, in the accent (warm while it needs you). The session pill at the bottom says what it does; nothing goes
// near the camera. No timer: it follows the "run" events.
if (bar && time) {
  const st = document.createElement("style");
  st.textContent = `
#sb-run { display: none; width: calc(6px * var(--u)); height: calc(6px * var(--u)); border-radius: 50%; margin-left: calc(6px * var(--u)); flex: none;
  background: var(--accent, #8b6cff); align-self: center; }
#sb-run.on { display: inline-block; }
#sb-run.needs { background: #f5a33b; }`;
  document.head.append(st);
  const dot = document.createElement("i");
  dot.id = "sb-run";
  dot.setAttribute("aria-hidden", "true");
  time.after(dot);
  const LIVE = new Set(["listening", "thinking", "acting", "needs", "paused"]);
  const runs = new Map();
  const draw = () => {
    const l = [...runs.values()].filter((r) => LIVE.has(r.state));
    dot.className = l.length ? "on" + (l.some((r) => r.state === "needs") ? " needs" : "") : "";
  };
  const take = (list) => { runs.clear(); for (const r of list || []) runs.set(r.id, r); draw(); };
  window.addEventListener("phone-event", (e) => { const ev = e.detail; if (ev && ev.type === "run" && ev.run) { runs.set(ev.run.id, ev.run); draw(); } });
  window.addEventListener("phone-events-open", () => fetch("/api/runs").then((r) => r.json()).then((r) => take(r && r.runs)).catch(() => {}));
  fetch("/api/runs").then((r) => r.json()).then((r) => take(r && r.runs)).catch(() => {});
}
