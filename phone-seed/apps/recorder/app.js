// Voice Recorder (ui lane, board #57; server side shell/recorder.mjs, docs/APPS.md "Voice Recorder app"). The big button
// records and stops; while it records the level meter draws the voice and the time runs (both from the server's
// `recorder` events, 10 a second). Recordings list newest first; a tap opens one with play or pause and a position
// slider; More renames or deletes it. "Reduce background noise" records from the phone's echo-cancelled voice source.

const { api, el, toast, haptic, actions, prompt, confirm } = window.PK;
const post = (p, body) => api(p, { body });
const $ = (id) => document.getElementById(id);
const S = { recording: null, items: [], open: null, levels: [] };
const fmt = (ms) => { const s = Math.max(0, Math.round((ms || 0) / 1000)), p2 = (n) => String(n).padStart(2, "0"); return s >= 3600 ? Math.floor(s / 3600) + ":" + p2(Math.floor(s / 60) % 60) + ":" + p2(s % 60) : Math.floor(s / 60) + ":" + p2(s % 60); };
const when = (t) => new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const audio = new Audio();
audio.preload = "metadata";

async function load() {
  try {
    const r = await api("/api/recorder");
    S.items = r.items || []; S.recording = r.recording; $("clean").checked = r.clean !== false;
  } catch { toast("Couldn't load the recordings. Try again"); }
  renderList(); renderDeck();
}
function renderList() {
  const L = $("list");
  L.textContent = "";
  if (!S.items.length) { L.append(el("div", { class: "empty", text: "No recordings yet. Tap the red button to record a voice memo." })); return; }
  const g = el("div", { class: "pk-group" });
  for (const it of S.items) {
    const open = S.open === it.file;
    const row = el("div", { class: "item" + (open ? " open" : "") });
    const m = el("button", { class: "m", onclick: () => toggle(it) }, el("b", { text: it.name }), el("span", { text: when(it.mtime) + (it.ms ? "  ·  " + fmt(it.ms) : "") }));
    const more = el("button", { class: "pk-ib", "aria-label": "More for " + it.name, onclick: () => menu(it) }, el("i", { class: "g", style: "--m:url(ic/more.png)" }));
    row.append(el("div", { class: "top" }, m, more));
    if (open) {
      const pp = el("button", { class: "pk-ib pk-accent", "aria-label": audio.paused ? "Play" : "Pause", onclick: () => { haptic("click"); if (audio.paused) audio.play().catch(() => toast("Couldn't play it")); else audio.pause(); } },
        el("i", { class: "g", style: "--m:url(ic/" + (audio.paused ? "play" : "pause") + ".png)" }));
      const pos = el("input", { type: "range", min: "0", max: "1000", value: "0", "aria-label": "Position" });
      const t = el("span", { class: "t", text: "0:00 / " + fmt(it.ms) });
      pos.oninput = () => { if (audio.duration) audio.currentTime = pos.value / 1000 * audio.duration; };
      row.append(el("div", { class: "play" }, pp, pos, t));
      row._ui = { pp, pos, t };
    }
    g.append(row);
  }
  L.append(g);
}
function toggle(it) {
  haptic("click");
  if (S.open === it.file) { S.open = null; audio.pause(); renderList(); return; }
  S.open = it.file;
  audio.src = "/api/recorder/file?file=" + encodeURIComponent(it.file);
  renderList();
  audio.play().catch(() => {});
}
const openRow = () => [...document.querySelectorAll(".item.open")][0];
for (const ev of ["play", "pause", "ended"]) audio.addEventListener(ev, () => { const r = openRow(); if (!r || !r._ui) return; r._ui.pp.firstChild.style.setProperty("--m", "url(ic/" + (audio.paused ? "play" : "pause") + ".png)"); r._ui.pp.setAttribute("aria-label", audio.paused ? "Play" : "Pause"); });
audio.addEventListener("timeupdate", () => { const r = openRow(); if (!r || !r._ui || !audio.duration) return; r._ui.pos.value = String(Math.round(audio.currentTime / audio.duration * 1000)); r._ui.t.textContent = fmt(audio.currentTime * 1000) + " / " + fmt(audio.duration * 1000); });
function menu(it) {
  actions(it.name, [
    { label: "Rename", run: async () => { const n = await prompt("Rename", { value: it.name }); if (!n || n === it.name) return; try { await post("/api/recorder/rename", { file: it.file, to: n }); if (S.open === it.file) S.open = null; load(); } catch (e) { toast(e.message || "Couldn't rename it"); } } },
    { label: "Delete", danger: true, run: async () => {
      if (!(await confirm("Delete " + it.name + "?", { ok: "Delete", danger: true }))) return;
      if (S.open === it.file) { audio.pause(); S.open = null; }
      try { await post("/api/recorder/delete", { file: it.file }); haptic("success"); load(); } catch { toast("Couldn't delete it"); }
    } },
  ]);
}

// ---- recording ----
function renderDeck() {
  const on = !!S.recording;
  $("rec").classList.toggle("on", on);
  $("rec").setAttribute("aria-label", on ? "Stop" : "Record");
  $("clock").textContent = fmt(on ? S.recording.ms : 0);
  $("clean").disabled = on;
  if (!document.hidden) drawMeter();      // in the background the levels are kept and drawn on the way back
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) renderDeck(); });
function drawMeter() {
  const c = $("meter"), dpr = window.devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
  if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  const g = c.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const n = Math.floor(w / 6), lv = S.levels.slice(-n);
  g.fillStyle = S.recording ? "#ff453a" : getComputedStyle(document.body).getPropertyValue("--text-dim") || "#888";
  for (let i = 0; i < n; i++) {
    const v = lv[i - (n - lv.length)] ?? 0;
    const bh = Math.max(2, v * (h - 4));
    g.fillRect(i * 6 + 1, (h - bh) / 2, 3, bh);
  }
}
$("rec").onclick = async () => {
  haptic(S.recording ? "click" : "press");
  if (S.recording) {
    try { const r = await post("/api/recorder/stop", {}); if (r && r.ok === false && r.error) toast(r.error); } catch { toast("Couldn't stop. Try again"); }
    S.recording = null; S.levels = []; renderDeck(); load();
  } else {
    try { await post("/api/recorder/start", { clean: $("clean").checked }); S.recording = { ms: 0, level: 0 }; S.levels = []; audio.pause(); renderDeck(); }
    catch (e) { toast(e.message || "Couldn't start recording"); }
  }
};
try {
  const es = new EventSource("/api/events");
  es.addEventListener("message", (m) => {
    let ev; try { ev = JSON.parse(m.data); } catch { return; }
    if (ev.type !== "recorder") return;
    if (ev.stopped) { toast(ev.stopped); return; }        // the server ended it: a full disk or the 3 hour limit
    if (ev.changed) { load(); return; }
    S.recording = ev.recording;
    if (ev.recording) { S.levels.push(ev.recording.level || 0); if (S.levels.length > 600) S.levels.splice(0, S.levels.length - 300); }   // the meter shows the last ~70
    renderDeck();
  });
  es.onopen = () => load();
} catch { /* no events */ }
window.addEventListener("resize", drawMeter);
load();
