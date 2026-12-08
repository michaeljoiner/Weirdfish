// Voice assistant overlay (shell/assistant.mjs, docs/ASSISTANT.md): a glowing screen edge that
// follows the microphone level, the live transcript and the answer in a card at the bottom.
// Loaded by overlay.html next to overlay.js. A tap anywhere stops listening or speaking.
// Follows the `assistant` event; draws nothing and runs no timer while idle. State "working": the brain
// handed a change to a task (an agent turn); the status line shows its live step until the result is spoken.
// A tap closes the overlay; a running task goes on and its result arrives as a notification.
// A tap on the card while it shows an answer (#237) opens that chat in the Agents app instead: the server stops the
// voice, saves the turn to its chat if needed and navigates (POST /api/assistant/open).

(function () {
  const hosted = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.host);
  const host = (m) => { if (hosted) try { window.webkit.messageHandlers.host.postMessage(JSON.stringify(m)); } catch (e) { /* not hosted */ } };
  const post = (p, b) => fetch(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b || {}) }).catch(() => {});

  const css = document.createElement("link");
  css.rel = "stylesheet"; css.href = "assistant.css";
  document.head.append(css);

  const root = document.createElement("div");
  root.id = "asst";
  root.setAttribute("aria-hidden", "true");
  root.innerHTML = '<div class="asst-edge soft"></div><div class="asst-edge base"></div><div class="asst-edge e2"></div>' +
    '<div class="asst-card"><div class="asst-status"></div><div class="asst-you"></div><div class="asst-rich"></div><div class="asst-reply"></div>' +
    '<div class="asst-open" hidden><span>Open in Agents</span><i></i></div></div>';
  document.body.append(root);
  const $ = (s) => root.querySelector(s);

  // ---- the edge's shape (#212): the panel's real outline from shell/ui/panel.json (the stock rounded-corner masks).
  // Corners are stored turned to the top-left; walk them clockwise. Scaled from the live width (1080 panel px to
  // innerWidth CSS px), so any display size fits. Each of the two edge frames (core and soft glow together, and its turned
  // twin) is painted once into its own canvas: strokes centred on the outline with a blurred falloff, then the plasma
  // gradient drawn into them. The compositor only fades two still textures; no masks or filters run per frame (a CSS
  // mask of blurred SVG strokes cost about 15% more GPU than the old edge at 120 Hz, measured with gpustat). Built again
  // on a resize. Without canvas conic gradients the SVG masks stand in.
  let panel = null, painted = "";
  function outline(P, k) {
    const W = P.width, H = P.height, c = P.corners, pts = [];
    for (const [x, y] of c.tr) pts.push([W - x, y]);
    for (const [x, y] of c.br.slice().reverse()) pts.push([W - x, H - y]);
    for (const [x, y] of c.bl) pts.push([x, H - y]);
    for (const [x, y] of c.tl.slice().reverse()) pts.push([x, y]);
    return "M" + pts.map(([x, y]) => (x * k).toFixed(2) + " " + (y * k).toFixed(2)).join("L") + "Z";
  }
  // One calm colour (owner, 2026-11-17: no rainbow or neon, "really professional kinda like claude computer use or
  // codex computer use"; issue #1423): the theme's accent, calmed the same way as the phone-use overlay
  // (shell/agentd.py palette(): saturation 0.3 to 0.48, a grey accent gives a warm clay tone). It replaced the
  // blue/violet/magenta plasma (#212).
  function calm() {
    const v = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
    let r = 0.5, g = 0.5, b = 0.5, m = /^#([0-9a-f]{6})$/i.exec(v);
    if (m) { const n = parseInt(m[1], 16); r = (n >> 16) / 255; g = ((n >> 8) & 255) / 255; b = (n & 255) / 255; }
    else if ((m = /rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)/i.exec(v))) { r = m[1] / 255; g = m[2] / 255; b = m[3] / 255; }
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), dl = mx - mn;
    let hh = 0, s = mx ? dl / mx : 0;
    if (dl) hh = (mx === r ? ((g - b) / dl) % 6 : mx === g ? (b - r) / dl + 2 : (r - g) / dl + 4) / 6;
    if (hh < 0) hh += 1;
    if (s < 0.12) { hh = 0.045; s = 0.5; }
    s = Math.min(0.48, Math.max(0.3, s * 0.7));
    const V = 0.96, f = (n) => { const k = (n + hh * 6) % 6; return V - V * s * Math.max(0, Math.min(k, 4 - k, 1)); };
    return `rgb(${Math.round(f(5) * 255)},${Math.round(f(3) * 255)},${Math.round(f(1) * 255)})`;
  }
  // one frame: strokes [width, alpha, blur] in CSS px, filled with the calm colour
  function frame(el, d, w, h, scale, colour, strokes) {
    const c = el.querySelector("canvas") || el.appendChild(document.createElement("canvas"));
    const W = Math.round(w * scale), H = Math.round(h * scale), x = c.getContext("2d"), path = new Path2D(d), off = W + 200;
    c.width = W; c.height = H;
    x.clearRect(0, 0, W, H);
    x.lineJoin = "round";
    for (const [wd, a, blur] of strokes) {
      x.save(); x.scale(scale, scale); x.lineWidth = wd;
      if (blur) {   // the shadow alone: the stroke is drawn off the canvas and its shadow lands on the outline
        x.shadowColor = `rgba(0,0,0,${a})`; x.shadowBlur = blur * scale; x.shadowOffsetX = off;
        x.translate(-off / scale, 0); x.strokeStyle = "#000";
      } else x.strokeStyle = `rgba(0,0,0,${a})`;
      x.stroke(path); x.restore();
    }
    x.globalCompositeOperation = "source-in"; x.fillStyle = colour; x.fillRect(0, 0, W, H);
    x.globalCompositeOperation = "source-over";
  }
  function shape() {
    if (!panel || !innerWidth) return;
    const w = innerWidth, h = innerHeight, k = w / panel.width, d = outline(panel, k), dpr = devicePixelRatio || 1;
    const ctx = document.createElement("canvas").getContext("2d");
    painted = calm();
    root.style.setProperty("--asst-c", painted);
    if (ctx && window.Path2D) {
      // a thin line with a soft glow inside it, like the phone-use edge: the soft glow, the falloff, the core
      const strokes = [[34, 0.32, 14], [12, 0.5, 6], [3, 1, 0]];
      frame($(".asst-edge.base"), d, w, h, dpr, painted, strokes);
      root.classList.add("shaped", "painted");
      return;
    }
    const svg = (body) => 'url("data:image/svg+xml,' + encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
      '<defs><filter id="b" x="-5%" y="-5%" width="110%" height="110%"><feGaussianBlur stdDeviation="5"/></filter>' +
      '<filter id="s" x="-5%" y="-5%" width="110%" height="110%"><feGaussianBlur stdDeviation="12"/></filter></defs>' + body + "</svg>") + '")';
    const p = (wd, extra) => `<path d="${d}" fill="none" stroke="#000" stroke-width="${wd}" stroke-linejoin="round" ${extra || ""}/>`;
    root.style.setProperty("--asst-mask", svg(p(22, 'filter="url(#b)" stroke-opacity="0.55"') + p(7)));
    root.style.setProperty("--asst-mask-soft", svg(p(52, 'filter="url(#s)"')));
    root.classList.add("shaped");
  }
  fetch("panel.json").then((r) => r.json()).then((P) => { if (P && P.corners && P.width) { panel = P; shape(); } }).catch(() => {});
  addEventListener("resize", () => shape());
  const status = $(".asst-status"), you = $(".asst-you"), reply = $(".asst-reply"), rich = $(".asst-rich");

  // ---- rich answers: the server sends `card` with a local answer (weather, timer, battery, time) ----
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  // WMO weather codes (Open-Meteo) to an icon: sun, partly, cloud, fog, rain, snow, storm.
  function wxKind(code, night) {
    if (code == null) return "cloud";
    if (code === 0 || code === 1) return night ? "moon" : "sun";
    if (code === 2) return "partly";
    if (code === 3) return "cloud";
    if (code === 45 || code === 48) return "fog";
    if (code >= 95) return "storm";
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
    return "rain";
  }
  const SUN = '<circle class="wx-sun" cx="24" cy="24" r="9"/><g class="wx-rays">' +
    [0, 45, 90, 135, 180, 225, 270, 315].map((a) => `<line x1="24" y1="6" x2="24" y2="10" transform="rotate(${a} 24 24)"/>`).join("") + "</g>";
  const CLOUD = (x = 0, y = 0, cls = "wx-cloud") => `<path class="${cls}" transform="translate(${x} ${y})" d="M14 36h20a8 8 0 0 0 0-16 11 11 0 0 0-21-2A8 8 0 0 0 14 36z"/>`;
  const WX = {
    sun: SUN,
    moon: '<path class="wx-sun" d="M30 8a14 14 0 1 0 10 22A12 12 0 0 1 30 8z"/>',
    partly: '<g transform="translate(-6 -6) scale(.8)">' + SUN + "</g>" + CLOUD(2, 2),
    cloud: CLOUD(0, 0, "wx-cloud dim") + CLOUD(4, 4),
    fog: CLOUD(0, -4) + '<g class="wx-line"><line x1="10" y1="40" x2="38" y2="40"/><line x1="14" y1="45" x2="34" y2="45"/></g>',
    rain: CLOUD(0, -4) + '<g class="wx-drop"><line x1="17" y1="37" x2="15" y2="43"/><line x1="25" y1="37" x2="23" y2="43"/><line x1="33" y1="37" x2="31" y2="43"/></g>',
    snow: CLOUD(0, -4) + '<g class="wx-flake"><circle cx="16" cy="40" r="1.8"/><circle cx="24" cy="44" r="1.8"/><circle cx="32" cy="40" r="1.8"/></g>',
    storm: CLOUD(0, -4) + '<path class="wx-bolt" d="M25 34l-5 8h5l-3 7 8-10h-5l3-5z"/>',
  };
  const wxIcon = (code, night, cls = "") => `<svg class="wx ${cls}" viewBox="0 0 48 48" aria-hidden="true">${WX[wxKind(code, night)]}</svg>`;
  const ring = (frac, inner) => {
    const C = 2 * Math.PI * 42;
    return `<div class="rc-ring"><svg viewBox="0 0 100 100"><circle class="rc-track" cx="50" cy="50" r="42"/>` +
      `<circle class="rc-fill" cx="50" cy="50" r="42" stroke-dasharray="${C.toFixed(1)}" stroke-dashoffset="${(C * (1 - Math.max(0, Math.min(1, frac)))).toFixed(1)}"/></svg><div class="rc-in">${inner}</div></div>`;
  };
  const mmss = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(x).padStart(2, "0"); };

  let timerTick = 0;
  function paintCard(c) {
    clearInterval(timerTick); timerTick = 0;
    rich.className = "asst-rich";
    if (!c || !c.type) { rich.innerHTML = ""; root.classList.remove("has-rich"); return; }
    rich.classList.add("rc-" + c.type);
    if (c.type === "weather") {
      const night = !!c.night;
      const days = (c.days || []).slice(0, 5).map((d) =>
        `<div class="rc-day"><span>${esc(d.name)}</span>${wxIcon(d.code, false, "sm")}<b>${esc(d.hi)}°</b><i>${esc(d.lo)}°</i></div>`).join("");
      rich.innerHTML = `<div class="rc-wx-top">${wxIcon(c.code, night, "big")}<div class="rc-wx-now"><div class="rc-temp">${esc(c.temp)}°</div>` +
        `<div class="rc-place">${esc(c.place || "")}</div><div class="rc-words">${esc(c.words || "")}${c.hi != null ? ` · H ${esc(c.hi)}° L ${esc(c.lo)}°` : ""}</div></div></div>` +
        (days ? `<div class="rc-days">${days}</div>` : "");
    } else if (c.type === "timer") {
      const end = Date.now() + c.seconds * 1000;
      const draw = () => {
        const left = (end - Date.now()) / 1000;
        rich.innerHTML = ring(left / c.seconds, `<div class="rc-big">${mmss(left)}</div><div class="rc-sub">${esc(c.label || "Timer")}</div>`);
        if (left <= 0) { clearInterval(timerTick); timerTick = 0; }
      };
      draw(); timerTick = setInterval(draw, 250);
    } else if (c.type === "battery") {
      rich.innerHTML = ring(c.pct / 100, `<div class="rc-big">${esc(c.pct)}%</div><div class="rc-sub">${c.charging ? "Charging" : c.full ? "Full" : "Battery"}</div>`);
      rich.classList.toggle("low", c.pct <= 20);
    } else if (c.type === "time") {
      rich.innerHTML = `<div class="rc-clock">${esc(c.big)}</div><div class="rc-sub">${esc(c.sub || "")}</div>`;
    } else { rich.innerHTML = ""; }
    root.classList.add("has-rich");
  }

  let state = "idle", beat = 0, hideT = 0, level = 0, raf = 0;
  const LABEL = { listening: "Listening", thinking: "Thinking", working: "Working on it", speaking: "", starting: "Listening", done: "Done", stopped: "Stopped" };
  // The finish (#88): "done" puts a check on the card and stills the edge while the answer lingers; "stopped" says
  // why ("Stopped: It took too long") and stays up STOP_MS after the session closes, so the reason can be read.
  const STOP_MS = 2600;
  const stoppedLine = (why) => { why = String(why || "").trim(); return /^stopped\b/i.test(why) ? why : "Stopped" + (why ? ": " + why : ""); };

  // The overlay surface: an extension hook in overlay.js when it has one, else the host directly.
  // A full-surface "tray" takes every touch while the assistant is up. The host unmaps a surface
  // whose page reports idle, so a beat says busy while we are shown.
  // Renewed every 10 s only while the assistant is up (the claim lapses after 30 s unrenewed). It may last
  // up to 6 minutes: the overlay waits up to 4 for a task's result, then speaks it.
  let renew = 0;
  const CLAIM = { maxMs: 360000 };
  // While an agent uses the phone (the brain's tap, type, scroll: shell/agentuse.mjs) this full-surface tray would
  // take its taps, so the assistant lets go of the surface and phone-agentd's own overlay (cursor, pill, Stop)
  // shows instead. The session goes on; the answer takes the surface again.
  let driving = false;
  function claim(on) {
    if (on && driving) on = false;
    const ov = window.phoneOverlay;
    clearInterval(renew); renew = 0;
    if (ov && ov.claim) {
      ov.claim("assistant", on, CLAIM);
      if (on) renew = setInterval(() => { if (state !== "idle") ov.claim("assistant", true, CLAIM); else claim(false); }, 10000);
      return;
    }
    if (on) {
      host({ op: "show", mode: "tray", kb: false });
      if (!beat) beat = setInterval(() => host({ op: "busy", v: true }), 400);
      host({ op: "busy", v: true });
    } else {
      clearInterval(beat); beat = 0;
      const other = document.querySelector('.tray[aria-hidden="false"]') || (document.getElementById("banners") || {}).firstElementChild;
      if (!other) host({ op: "hide" });
      host({ op: "busy", v: !!other });
    }
  }

  // The fade in and out (220 ms) often starts with no finger on the screen (wake word, power key), where the panel
  // scans at 60 Hz: keep the full rate for it (overlay.js fastHz, the refresh-busy hint).
  const fast = () => host({ op: "refresh-busy", secs: 0.4 });

  function paintLevel() {
    raf = 0;
    root.style.setProperty("--lvl", level.toFixed(3));
  }

  // No assistant event for 20 s while shown: ask the server what it is doing (a restart drops its session
  // without an idle event) and close if it is idle; unreachable for 70 s, close anyway. While a task runs
  // the server repeats its step every 15 s, so a long task keeps the overlay up.
  let quiet = 0, lastEv = 0;
  function checkQuiet() {
    if (state === "idle") return;
    if (Date.now() - lastEv > 70000) { stopLocal("Lost touch with the assistant"); return; }
    fetch("/api/assistant").then((r) => r.json()).then((s) => {
      if (state !== "idle" && Date.now() - lastEv > 19000 && s && s.state === "idle") hide({ error: "" });
    }).catch(() => {});
    quiet = setTimeout(checkQuiet, 10000);
  }
  // ---- the card as a button (#237): only while an answer is on it and the server said it can be opened ----
  const card = $(".asst-card"), openHint = $(".asst-open");
  let canOpen = false, opening = false, kept = false;
  function setOpen(on) {
    on = !!on && !!reply.textContent;
    if (on === canOpen) return;
    canOpen = on;
    openHint.hidden = !on;
    card.classList.toggle("can-open", on);
    if (on) { card.setAttribute("role", "button"); card.setAttribute("aria-label", "Open this answer in the Agents app"); }
    else { card.removeAttribute("role"); card.removeAttribute("aria-label"); }
  }
  function openChat() {
    if (opening) return;
    opening = true;
    status.textContent = "Opening\u2026";
    fetch("/api/assistant/open", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
      .then((r) => r.json()).catch(() => null).then((r) => {
        opening = false;
        if (r && r.ok) { if (state !== "idle") hide(); return; }
        // still up (the server only stops the voice when it can open the chat): say why, the card stays
        if (state !== "idle") status.textContent = (r && r.error) || "Could not open the chat";
      });
  }

  function show(ev) {
    clearTimeout(hideT);
    clearTimeout(quiet);
    lastEv = Date.now();
    quiet = setTimeout(checkQuiet, 20000);
    if (state === "idle") {
      if (panel && calm() !== painted) shape();     // the theme's accent changed since the edge was painted
      claim(true);
      fast();
      root.classList.add("on");
      root.setAttribute("aria-hidden", "false");
      you.textContent = ""; reply.textContent = ""; paintCard(null); setOpen(false); opening = false; kept = false;
    }
    if (ev.state === "stopped" && state !== "stopped") stoppedAt = Date.now();
    state = ev.state;
    root.dataset.state = state;
    status.textContent = ev.status || LABEL[state] || "";
    if (typeof ev.text === "string" && ev.text) you.textContent = ev.text;
    if (ev.reply) reply.textContent = ev.reply;
    if (ev.card) paintCard(ev.card);
    // a follow-up listen (ev.keep) leaves the last question, answer and card up until the owner says something new
    if (state === "listening" && ev.text === "" && !ev.level && !ev.keep) { you.textContent = ""; reply.textContent = ev.reply || ""; paintCard(null); }
    if (ev.keep) kept = true;
    else if (kept && (state === "thinking" || state === "working" || (state === "listening" && typeof ev.text === "string"))) {
      kept = false; setOpen(false); paintCard(null);
      if (!ev.reply) reply.textContent = "";
    }
    // an answer that can be opened sets it; a new request (listening, thinking, working) takes it away
    if (ev.reply && ev.open) setOpen(true);
    else if (!kept && ((state !== "speaking" && state !== "done") || !reply.textContent)) setOpen(false);
    // a follow-up listen after an answer: the request is done, the microphone is open for more
    if (state === "listening" && ev.keep && !ev.status) status.textContent = "Done \u00b7 listening for more";
    root.classList.toggle("finished", state === "done" || (state === "listening" && kept));
    if (opening) status.textContent = "Opening\u2026";
    if (ev.error) status.textContent = state === "stopped" ? stoppedLine(ev.error) : ev.error;
    if (typeof ev.level === "number") { level = Math.min(1, ev.level); if (!raf) raf = requestAnimationFrame(paintLevel); }
  }

  function hide(ev) {
    clearTimeout(quiet);
    clearTimeout(hideT);
    // the session closed on an error: show "Stopped: why" first (the server sends state "stopped" just before; an
    // older server only sends the idle with its error), then fade out
    if (ev && !ev.held && state !== "idle" && (ev.error || state === "stopped")) {
      if (state !== "stopped") show({ state: "stopped", error: ev.error });
      clearTimeout(quiet);
      const hold = Math.max(1200, STOP_MS - (Date.now() - stoppedAt));
      hideT = setTimeout(() => { if (state === "stopped") hide({ held: true }); }, hold);
      return;
    }
    state = "idle";
    root.dataset.state = "idle";
    root.classList.remove("finished");
    setOpen(false); kept = false;
    clearInterval(timerTick); timerTick = 0;
    if (root.classList.contains("on")) fast();
    root.classList.remove("on");
    root.setAttribute("aria-hidden", "true");
    hideT = setTimeout(() => claim(false), 350);
  }
  let stoppedAt = 0;
  // the overlay's own stop (the server went quiet): the same Stopped line, then away
  function stopLocal(why) {
    show({ state: "stopped", error: why });
    clearTimeout(quiet);
    hideT = setTimeout(() => { if (state === "stopped") hide({ held: true }); }, STOP_MS);
  }

  root.addEventListener("click", (e) => {
    if (state === "idle") return;
    if (canOpen && e.target && e.target.closest && e.target.closest(".asst-card")) { openChat(); return; }
    post("/api/assistant/stop");
    hide();
  });

  function onEvent(ev) {
    if (ev.type === "agent-use") {
      // a run waiting for the owner's answer to the agent's question (agentuse.mjs holdRun) gives the surface back:
      // the question shows here while the session listens for the answer
      const on = (ev.state === "running" || ev.state === "paused") && !ev.waiting;
      if (on === driving) return;
      driving = on;
      root.classList.toggle("driving", on);
      if (state !== "idle") claim(!on);
      return;
    }
    if (ev.type === "lock" && state !== "idle") { post("/api/assistant/stop"); hide(); return; }
    if (ev.type !== "assistant") return;
    if (ev.state === "idle") { if (state !== "idle") hide(ev); return; }
    show(ev);
  }

  // Share overlay.js's event stream when it offers one, else open our own.
  if (window.phoneCC && window.phoneCC.onEvent) window.phoneCC.onEvent(onEvent);
  else {
    const open = () => {
      const es = new EventSource("/api/events");
      es.onmessage = (m) => { try { onEvent(JSON.parse(m.data)); } catch (e) { /* bad event */ } };
      es.onerror = () => { if (es.readyState === EventSource.CLOSED) setTimeout(open, 3000); };
    };
    open();
  }
  window.phoneAssistant = { start: () => post("/api/assistant/start", { trigger: "overlay" }), stop: () => post("/api/assistant/stop") };
})();
