"use strict";
// Weather app. Data comes from the local server (/api/weather*); nothing else is fetched.
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
// X-Phone-App: the server asks the owner about location per app (shell/location-perm.mjs); this is the Weather app.
// 20 s at most: a server that never answers would leave a spinner up for ever (the location fix waits up to 75 s, so it gets 90)
const j = async (u, body, ms = 20000) => {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms);
  try { const r = await fetch(u, body ? { method: "POST", body: JSON.stringify(body), headers: { "X-Phone-App": "weather" }, signal: ac.signal } : { headers: { "X-Phone-App": "weather" }, signal: ac.signal }); return await r.json(); }
  finally { clearTimeout(t); }
};
let units = "us", pages = [], active = 0, saved = {};
// The app's location settings, from /api/weather/places: useHere ("Use my current location"), and loc: the Location
// switch and Weather's permission ("allow", "deny", or "ask": not decided yet). Read without asking anything.
let cfg = { useHere: true, loc: { enabled: true, access: "allow" } };
try { saved = JSON.parse(localStorage.getItem("weather.ui") || "{}"); } catch {}

// ---- conditions ------------------------------------------------------------
const COND = [[[0, 1], "clear", "Clear"], [[2], "partly", "Partly cloudy"], [[3], "cloudy", "Overcast"], [[45, 48], "fog", "Fog"],
  [[51, 53, 55], "drizzle", "Drizzle"], [[56, 57, 66, 67], "sleet", "Freezing rain"], [[61, 63, 80, 81], "rain", "Rain"], [[65, 82], "heavy-rain", "Heavy rain"],
  [[71, 73, 75, 77, 85, 86], "snow", "Snow"], [[95, 96, 99], "thunder", "Thunderstorm"]];
const cond = (c) => { const e = COND.find((x) => x[0].includes(c)) || COND[1]; return { kind: e[1], text: c === 1 ? "Mostly clear" : c === 75 || c === 86 ? "Heavy snow" : e[2] }; };
const gkind = (k, day) => k === "clear" ? (day ? "clear-day" : "clear-night") : k === "partly" ? (day ? "partly-cloudy-day" : "partly-cloudy-night") : k;
const PARTS = { "clear-day": '<b class="sun"></b>', "clear-night": '<b class="moon"></b>',
  "partly-cloudy-day": '<b class="sun sm"></b><b class="cl"></b>', "partly-cloudy-night": '<b class="moon sm"></b><b class="cl"></b>',
  cloudy: '<b class="cl bk"></b><b class="cl dk"></b>', fog: '<b class="cl"></b><b class="fl" style="top:.78em;width:.6em"></b><b class="fl" style="top:.88em;width:.7em;left:.24em"></b>',
  drizzle: '<b class="cl dk"></b><b class="d" style="left:.34em"></b><b class="d" style="left:.6em"></b>',
  rain: '<b class="cl dk"></b><b class="d" style="left:.3em"></b><b class="d" style="left:.48em;top:.82em"></b><b class="d" style="left:.66em"></b>',
  "heavy-rain": '<b class="cl dd"></b><b class="d" style="left:.26em"></b><b class="d" style="left:.4em;top:.84em"></b><b class="d" style="left:.54em"></b><b class="d" style="left:.68em;top:.84em"></b>',
  thunder: '<b class="cl dd"></b><b class="bolt"></b>', snow: '<b class="cl"></b><b class="f" style="left:.3em"></b><b class="f" style="left:.48em;top:.9em"></b><b class="f" style="left:.66em"></b>',
  sleet: '<b class="cl dk"></b><b class="d" style="left:.32em"></b><b class="f" style="left:.52em;top:.88em"></b><b class="d" style="left:.68em"></b>',
  wind: '<b class="wl" style="top:.3em;width:.6em"></b><b class="wl" style="top:.47em;width:.76em"></b><b class="wl" style="top:.64em;width:.5em"></b>',
  // the hourly strip's sunrise and sunset: half a sun on the horizon, an arrow up or down
  sunrise: '<b class="sun hz"></b><b class="hzl"></b><b class="hza up"></b>', sunset: '<b class="sun hz"></b><b class="hzl"></b><b class="hza"></b>' };
const haveImg = {};   // kind -> true when img/<kind>.png loaded
const glyph = (k, px) => haveImg[k] ? `<img class="g" style="width:${px}px;height:${px}px" src="img/${k}.png" alt="">` : `<i class="g" style="font-size:${px}px">${PARTS[k] || PARTS.cloudy}</i>`;
const probe = () => Promise.all(Object.keys(PARTS).map((k) => new Promise((ok) => { const i = new Image(); i.onload = () => { haveImg[k] = true; ok(); }; i.onerror = ok; i.src = `img/${k}.png`; })));

// ---- units and formats -----------------------------------------------------
const US = () => units === "us";
const deg = (c) => Math.round(US() ? c * 9 / 5 + 32 : c) + "°";
const wind = (k) => Math.round(US() ? k * 0.621371 : k), wu = () => US() ? "mph" : "km/h";
const DIRS = "N NNE NE ENE E ESE SE SSE S SSW SW WSW W WNW NW NNW".split(" ");
const DIR8 = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];   // words for the wind tile
// the place's own local time ("2026-11-15T14:05"), 12 or 24-hour as Settings > Date & time asks (PK.is24, #150)
const hr12 = (t) => { const h = +t.slice(11, 13); if (PK.is24()) return String(h).padStart(2, "0"); return h === 0 ? "12 AM" : h < 12 ? h + " AM" : h === 12 ? "12 PM" : h - 12 + " PM"; };
const tm = (t) => { const h = +t.slice(11, 13), m = t.slice(14, 16); if (PK.is24()) return String(h).padStart(2, "0") + ":" + m; return `${h % 12 || 12}:${m} ${h < 12 ? "AM" : "PM"}`; };
const mins = (t) => +t.slice(11, 13) * 60 + +t.slice(14, 16);
const dow = (d) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)).getDay()];
const pf = (x) => US() ? (x / 25.4).toFixed(2) : x.toFixed(1), pfu0 = () => US() ? "in" : "mm";
const uvName = (uv) => uv < 3 ? "Low" : uv < 6 ? "Moderate" : uv < 8 ? "High" : uv < 11 ? "Very high" : "Extreme";
const ago = (ms) => { const m = Math.round((Date.now() - ms) / 60000); return m < 1 ? "just now" : m < 60 ? m + " min ago" : Math.round(m / 60) + " hr ago"; };

// ---- sky -------------------------------------------------------------------
const SKY = { "clear-day": ["#2a78d4", "#55a3ee", "#a4d3f6"], "clear-night": ["#03060e", "#0a1838", "#1b2f5e"], dusk: ["#27356f", "#b3567c", "#f6a45c"],
  "partly-day": ["#3877b8", "#6a9dca", "#aac6de"], "partly-night": ["#091125", "#192643", "#2c3b5b"], "cloudy-day": ["#56677a", "#74869a", "#9aa8b6"], "cloudy-night": ["#131920", "#222b37", "#313d4b"],
  "rain-day": ["#37455a", "#4d5d70", "#6a7a8b"], "rain-night": ["#0b1017", "#17202b", "#233040"], thunder: ["#171b2a", "#2a3045", "#40475e"],
  "snow-day": ["#788ca1", "#a1b2c3", "#ccd7e2"], "snow-night": ["#1c2634", "#33435a", "#556981"], "fog-day": ["#8996a2", "#a8b2bb", "#c5cdd4"], "fog-night": ["#1f272f", "#323f49", "#495662"] };
function scene(d) {
  const c = d.current, day = !!c.is_day, k = cond(c.weather_code).kind, n = mins(c.time);
  const near = [d.daily.sunrise[0], d.daily.sunset[0]].some((s) => Math.abs(n - mins(s)) < 40);
  const sfx = day ? "-day" : "-night";
  let key = k === "clear" ? (near ? "dusk" : day ? "clear-day" : "clear-night") : k === "partly" ? (near && day ? "dusk" : "partly" + sfx) : k === "cloudy" ? "cloudy" + sfx : k === "fog" ? "fog" + sfx
    : k === "thunder" ? "thunder" : k === "snow" ? "snow" + sfx : "rain" + sfx;
  return { key, grad: SKY[key], fx: k === "snow" || k === "sleet" ? "snow" : ["drizzle", "rain", "heavy-rain", "thunder"].includes(k) ? (k === "drizzle" ? "drizzle" : k === "heavy-rain" || k === "thunder" ? "heavy" : "rain") : (!day || key === "dusk") && (k === "clear" || k === "partly") ? "stars" : "none",
    glow: (k === "clear" || k === "partly") && (day || near) ? 1 : 0, clouds: k === "clear" ? 0 : ["partly"].includes(k) ? 1 : 2, light: !day || key === "fog-night" ? "255,255,255" : ["rain-day", "cloudy-day", "thunder"].includes(key) ? "170,180,195" : "255,255,255", thunder: k === "thunder" };
}
let skyOn = "skA", lastKey = "", skyTop = "#0b1a3a";
// The home status bar above the app takes theme-color (shell/ui/app.js appBar): the sky's top, or the places list's
// background while that list is open.
function bar() {
  const open = document.getElementById("list")?.classList.contains("open");
  PK.syncBar(open ? getComputedStyle(document.getElementById("list")).backgroundColor : skyTop);
}
function setSky(s) {
  if (!s || s.key === lastKey) return; lastKey = s.key;
  const next = $("#" + (skyOn === "skA" ? "skB" : "skA")), cur = $("#" + skyOn);
  next.style.background = `linear-gradient(180deg, ${s.grad[0]} 0%, ${s.grad[1]} 55%, ${s.grad[2]} 100%)`;
  next.classList.add("on"); cur.classList.remove("on"); skyOn = next.id;
  document.body.dataset.glow = s.glow; document.body.dataset.clouds = s.clouds;
  document.documentElement.style.setProperty("--cloud", s.light);
  document.body.style.background = s.grad[0];
  document.documentElement.style.background = s.grad[0];   // the page behind the sky is sky too (no theme colour at any edge)
  skyTop = s.grad[0]; document.documentElement.style.setProperty("--skytop", s.grad[0]);
  bar();
  fx.set(s.fx, s.thunder);
}

// ---- particle layer (rain, snow, stars), 30 fps, paused when hidden -------
// It sits behind every page (#sky is under #pager), and near the text it gives way: the hero's lines are cut out with
// a soft edge and the cards damp what falls behind them, as iOS's Weather does, so rain never reads as falling over the
// words (board #85, the owner). Reduce motion (the system setting, or the phone's Settings > Accessibility switch,
// through localStorage "reduceMotion" or /api/appearance): one still frame, no flashes.
const fx = (() => {
  const cv = $("#fx"), cx = cv.getContext("2d"); let mode = "none", P = [], W = 0, H = 0, last = 0, raf = 0, thunderT = 0, thunderOn = false;
  // seeded, so a still frame draws the same particles every time (the harness compares it with a baseline)
  let seed = 1;
  const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  let rmApi = false;
  const still = () => { if (rmApi || matchMedia("(prefers-reduced-motion: reduce)").matches) return true; try { return localStorage.getItem("reduceMotion") === "1"; } catch (e) { return false; } };
  try { Promise.resolve(PK.api("/api/appearance")).then((a) => { if (a && a.reduceMotion === true && !rmApi) { rmApi = true; set(mode, thunderOn); } }).catch(() => {}); } catch (e) { /* no kit: the media query and localStorage decide */ }
  const size = () => { W = cv.width = innerWidth; H = cv.height = innerHeight; };
  const mk = (n, f) => Array.from({ length: n }, f);
  function set(m, thunder) {
    mode = m; thunderOn = !!thunder; size(); seed = 1; const r = rnd;
    P = m === "rain" ? mk(55, () => ({ x: r() * W, y: r() * H, l: 14 + r() * 12, v: 600 + r() * 300 })) : m === "heavy" ? mk(85, () => ({ x: r() * W, y: r() * H, l: 18 + r() * 14, v: 850 + r() * 400 }))
      : m === "drizzle" ? mk(35, () => ({ x: r() * W, y: r() * H, l: 8 + r() * 6, v: 380 + r() * 150 })) : m === "snow" ? mk(55, () => ({ x: r() * W, y: r() * H, r: 1.2 + r() * 2.6, v: 30 + r() * 50, p: r() * 6 }))
      : m === "stars" ? mk(70, () => ({ x: r() * W, y: r() * H * 0.62, r: 0.5 + r() * 1.3, p: r() * 6 })) : [];
    clearTimeout(thunderT); clearTimeout(raf); boxes = null;
    if (m === "none") { cx.clearRect(0, 0, W, H); return; }
    if (still()) { draw(0, 0); return; }                  // one frame, no loop, no flashes
    if (thunder) bolt();
    last = 0; raf = setTimeout(tick, 0);
  }
  function bolt() { thunderT = setTimeout(() => { if (!document.hidden) { const f = $("#flash"); f.classList.remove("on"); void f.offsetWidth; f.classList.add("on"); } bolt(); }, 4000 + Math.random() * 8000); }
  // the page in view, and where its text and cards are
  function curPage() { for (const p of document.querySelectorAll(".page")) { const r = p.getBoundingClientRect(); if (Math.abs(r.left) < W / 2) return p; } return null; }
  const textBox = (el) => { const rg = document.createRange(); rg.selectNodeContents(el); const r = rg.getBoundingClientRect(); return r.width && r.height ? r : null; };
  // The cut-outs are measured once and kept until something moves (scroll, paging, resize, a re-render), and at most
  // once a second besides, so a running animation does no layout reads in its frames.
  let boxes = null, boxesAt = 0;
  function measure() {
    const pg = curPage(), text = [], cards = [];
    if (pg) {
      for (const el of pg.querySelectorAll(".hero .name, .hero .temp, .hero .cond, .hero .hl, .hero .reg, .hero .loc, .hero .fl, .hero .stale")) { const r = textBox(el); if (r && r.bottom > 0 && r.top < H) text.push(r); }
      for (const el of pg.querySelectorAll(".card")) { const r = el.getBoundingClientRect(); if (r.bottom > 0 && r.top < H) cards.push(r); }
    }
    return { text, cards };
  }
  function mask(t) {
    if (!boxes || t - boxesAt > 1000 || t < boxesAt) { boxes = measure(); boxesAt = t; }
    if (!boxes.text.length && !boxes.cards.length) return;
    cx.save(); cx.globalCompositeOperation = "destination-out";
    // destination-out with alpha a keeps (1 - a) of what is there: the outer rings fade, the core clears
    const soft = (r, a, rings) => { for (const [g, al] of rings) { cx.globalAlpha = a * al; cx.fillRect(r.left - g, r.top - g, r.width + 2 * g, r.height + 2 * g); } };
    for (const r of boxes.text) soft(r, 1, [[26, 0.3], [14, 0.5], [6, 1]]);
    for (const r of boxes.cards) soft(r, 0.94, [[0, 1]]);  // behind the card's glass, as iOS blurs it: a trace only
    cx.restore();
  }
  function draw(t, dt) {
    cx.clearRect(0, 0, W, H);
    if (mode === "stars") { cx.fillStyle = "#fff"; for (const s of P) { cx.globalAlpha = 0.45 + 0.5 * Math.sin(t / 900 + s.p); cx.fillRect(s.x, s.y, s.r * 1.6, s.r * 1.6); } cx.globalAlpha = 1; }
    else if (mode === "snow") { cx.fillStyle = "rgba(255,255,255,.85)"; cx.beginPath(); for (const s of P) { s.y += s.v * dt; s.x += Math.sin(t / 1200 + s.p) * 18 * dt; if (s.y > H) { s.y = -5; s.x = Math.random() * W; } cx.moveTo(s.x + s.r, s.y); cx.arc(s.x, s.y, s.r, 0, 6.3); } cx.fill(); }
    else {
      cx.strokeStyle = "rgba(205,225,255,.5)"; cx.lineWidth = 1.3; cx.beginPath();
      for (const s of P) { s.y += s.v * dt; s.x -= s.v * dt * 0.15; if (s.y > H) { s.y = -s.l; s.x = Math.random() * (W + 80); } cx.moveTo(s.x, s.y); cx.lineTo(s.x - s.l * 0.15, s.y + s.l); }
      cx.stroke();
    }
    mask(t);
  }
  function tick() {
    // a 33 ms timer (30 fps) for rain and snow, 8 fps for the stars, which only twinkle; hidden, it stops until visible
    if (document.hidden) { raf = 0; return; }
    const t = performance.now(), dt = Math.min((t - last) / 1000, 0.1) || 0.033; last = t;
    draw(t, dt);
    raf = setTimeout(tick, mode === "stars" ? 125 : 33);
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden && mode !== "none" && !still()) { last = 0; clearTimeout(raf); raf = setTimeout(tick, 0); } });
  addEventListener("resize", () => set(mode, thunderOn));
  // a still frame follows the page: scrolling or paging moves the text, so the cut-outs are drawn again
  let redraw = 0;
  addEventListener("scroll", () => { boxes = null; if (still() && mode !== "none" && !redraw) redraw = requestAnimationFrame(() => { redraw = 0; seed = 1; set(mode, thunderOn); }); }, true);
  // something moved without a scroll (a day row opened): measure the cut-outs again; a still frame is drawn again
  const dirty = () => { boxes = null; if (still() && mode !== "none") { seed = 1; set(mode, thunderOn); } };
  return { set, dirty };
})();
const boxesDirty = () => fx.dirty();

// ---- page building ---------------------------------------------------------
// The skeleton has the hero's lines at their real sizes (hidden text), so the first forecast drops in without a jump.
const skeleton = '<div class="hero sk-hero" aria-busy="true"><div class="name">Loading</div><div class="reg">&nbsp;</div><div class="temp">--°</div><div class="cond"><i class="skl" style="width:7em"></i></div><div class="hl"><i class="skl" style="width:8em"></i></div></div>'
  + '<div class="sk1" style="height:calc(150px + 40px * var(--ts))"></div><div class="sk1" style="height:calc(560px * var(--ts2))"></div><div class="sk1" style="height:170px"></div>';
// The moon (iOS's Moon tile): the phase from the mean synodic month after a known new moon (2000-01-06 18:14 UTC);
// within a few hours of the almanac, which is plenty for a phase name and a picture. -> {age days, frac 0..1, lit 0..1, name}
const SYN = 29.530588853;
function moon(ms = Date.now()) {
  const age = (((ms - Date.UTC(2000, 0, 6, 18, 14)) / 86400000) % SYN + SYN) % SYN, f = age / SYN, lit = (1 - Math.cos(2 * Math.PI * f)) / 2;
  const name = f < 0.017 || f > 0.983 ? "New moon" : f < 0.233 ? "Waxing crescent" : f < 0.267 ? "First quarter" : f < 0.483 ? "Waxing gibbous"
    : f < 0.517 ? "Full moon" : f < 0.733 ? "Waning gibbous" : f < 0.767 ? "Last quarter" : "Waning crescent";
  return { age, frac: f, lit, name, toFull: Math.round(((SYN / 2 - age) % SYN + SYN) % SYN) };
}
// The lit part as an SVG path in a 0..100 box: the outer limb is a half circle, the terminator a half ellipse.
function moonSvg(f) {
  const k = Math.cos(2 * Math.PI * f), rx = Math.abs(k) * 46, wax = f < 0.5;
  const limb = wax ? 1 : 0, term = (k > 0) === wax ? 0 : 1;   // sweep flags: the limb on the lit side, the terminator bulging in or out
  return `<svg class="moonsvg" viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="46" fill="rgba(255,255,255,.14)"/>`
    + `<path d="M50 4 A46 46 0 0 ${limb} 50 96 A${rx.toFixed(1)} 46 0 0 ${term} 50 4Z" fill="#f2efe2"/></svg>`;
}
const card = (label, inner, cls = "") => `<div class="card ${cls}"><h3 class="lbl">${label}</h3>${inner}</div>`;
// Severe weather alerts (board #80; shell/weather.mjs, NWS): one card each under the place's name, the most severe
// first; a tap shows what to do and the full text.
const SEVCLS = { Extreme: "x", Severe: "s", Moderate: "m", Minor: "n", Unknown: "n" };
// The alert in a line: NWS's "* WHAT...Coastal flooding expected." (its headline only repeats the event, the issue time
// and the office, which the card already shows); the notification uses the same line (weather.mjs whatOf).
const alertWhat = (a) => { const m = /\*\s*WHAT\.\.\.([\s\S]*?)(?=\n\s*\*|\n\n|$)/.exec(a.description || ""); return m ? m[1].replace(/\s+/g, " ").trim() : ""; };
function alertsHtml(d) {
  const list = Array.isArray(d.alerts) ? d.alerts.slice(0, 3) : [];
  return list.map((a, k) => {
    const until = a.ends ? new Date(a.ends).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }) : "";
    const more = [a.instruction && `<p><b>What to do</b><br>${esc(a.instruction)}</p>`, a.description && `<p>${esc(a.description)}</p>`, a.area && `<p class="ar">${esc(a.area)}</p>`].filter(Boolean).join("");
    return `<div class="card alert sev-${SEVCLS[a.severity] || "n"}" data-alert="${k}" role="button" tabindex="0" aria-expanded="false"><span class="ev">${esc(a.event)}</span>`
      + `<span class="hd">${esc(alertWhat(a) || a.headline || a.area)}</span><span class="by">${esc(a.sender || "National Weather Service")}${until ? " · until " + esc(until) : ""}</span><div class="more">${more}</div></div>`;
  }).join("");
}
function summary(d, i) {
  const h = d.hourly, wet = []; for (let k = i; k < Math.min(i + 24, h.time.length); k++) if (h.precipitation_probability[k] >= 50) { wet.push(k); break; }
  if (wet.length) return `${cond(h.weather_code[wet[0]]).text} likely around ${hr12(h.time[wet[0]]).replace(" ", " ")}.`;
  const g = Math.max(...h.wind_gusts_10m.slice(i, i + 12)); if (g > 45) return `Gusts up to ${wind(g)} ${wu()} expected.`;
  return `${cond(d.current.weather_code).text} now. High of ${deg(d.daily.temperature_2m_max[0])} today, low of ${deg(d.daily.temperature_2m_min[0])}.`;
}
// Precipitation for the next two hours, from the 15-minute data (bars, mm per 15 min).
function nextHour(d) {
  const m = d.minutely; if (!m || !m.time || !m.precipitation || m.time.length < 4) return "";
  const nowT = d.current.time, fl = nowT.slice(0, 14) + String(Math.floor(+nowT.slice(14, 16) / 15) * 15).padStart(2, "0");
  const i0 = Math.max(0, m.time.findIndex((t) => t >= fl));
  const v = m.precipitation.slice(i0, i0 + 8), t = m.time.slice(i0, i0 + 8), mx = Math.max(...v);
  const first = v.findIndex((x) => x >= 0.1);
  if (mx < 0.1) return "";      // nothing coming: no card (iOS shows it only when rain is near)
  const stop = first <= 0 ? v.findIndex((x, k) => k > 0 && x < 0.1 && v.slice(k).every((y) => y < 0.1)) : -1;
  const txt = first <= 0 ? (stop > 0 ? `Precipitation stopping in about ${stop * 15} minutes.` : "Precipitation for at least 2 hours.") : `Precipitation starting in about ${first * 15} minutes.`;
  const bars = v.map((x, k) => `<i style="height:${Math.max(3, Math.min(x / Math.max(mx, 1), 1) * 100)}%" title="${tm(t[k])}"></i>`).join("");
  return card("Next 2 hours", `<div class="sum" style="border:0;padding-bottom:6px">${txt}</div><div class="pbars">${bars}</div><div class="pax"><span>Now</span><span>30 min</span><span>1 hr</span><span>1.5 hr</span></div>`);
}
function render(pg) {
  const d = pg.data, host = $(".in", pg.el), mini = $(".mini", pg.el);
  // My Location that cannot be shown (switched off in this app, Location off, Weather not allowed): what to do about it,
  // the same flow as the settings row, and a city search, instead of a dead page.
  const why = pg.here ? hereBlock(d) : "";
  if (why) { host.innerHTML = `<div class="err"><b>See the weather where you are</b><span class="why">${why}</span><button class="pk-btn on-sky" data-usehere>Use my current location</button><button class="pk-btn on-sky" data-search>Search for a city</button></div>`; mini.textContent = ""; pg.hero = null; return; }
  if (!d || d.error) { host.innerHTML = `<div class="err">${d && d.error === "location off" ? "Location is off. Turn it on in Settings, Location, to see the weather where you are." : d && d.error === "no location" ? "Could not work out where you are." : "No weather data yet. The phone may be offline."}<br><button class="pk-btn on-sky" data-retry>Try again</button></div>`; mini.textContent = ""; return; }
  const c = d.current, h = d.hourly, dy = d.daily, cd = cond(c.weather_code), day = !!c.is_day, pfu = pfu0();
  let i = h.time.findIndex((t) => t >= c.time.slice(0, 13) + ":00"); if (i < 0) i = 0;
  // the next 24 hours, with sunrise and sunset placed after the hour they fall in (as iOS's strip does)
  const sunEv = []; for (let k = 0; k < 2; k++) for (const [key, lab] of [["sunrise", "Sunrise"], ["sunset", "Sunset"]]) { const t = dy[key] && dy[key][k]; if (t && t > c.time) sunEv.push({ t, key, lab }); }
  const hours = []; for (let k = i; k < Math.min(i + 25, h.time.length); k++) { const hk = cond(h.weather_code[k]), pp = h.precipitation_probability[k];
    hours.push(`<div class="h"><small>${k === i ? "Now" : hr12(h.time[k])}</small>${glyph(gkind(hk.kind, h.is_day[k]), 32)}<span class="pp">${pp >= 20 ? pp + "%" : ""}</span><span>${deg(h.temperature_2m[k])}</span></div>`);
    const hh = h.time[k].slice(0, 13);
    if (k < Math.min(i + 24, h.time.length - 1)) for (const e of sunEv) if (e.t.slice(0, 13) === hh) hours.push(`<div class="h sunev"><small>${tm(e.t)}</small>${glyph(e.key, 32)}<span class="pp"></span><span>${e.lab}</span></div>`); }
  const lo = Math.min(...dy.temperature_2m_min), hi = Math.max(...dy.temperature_2m_max), span = hi - lo || 1;
  const days = dy.time.map((t, k) => { const dk = cond(dy.weather_code[k]), a = dy.temperature_2m_min[k], b = dy.temperature_2m_max[k], l = (a - lo) / span, w = Math.max((b - a) / span, 0.08), pp = dy.precipitation_probability_max[k];
    const dot = k === 0 ? `<u style="left:${Math.min(Math.max((c.temperature_2m - a) / (b - a || 1), 0.05), 0.95) * 100}%"></u>` : "";
    // A tap opens the day's details under its row (condition, rain, wind, UV, sun times, feels like).
    const fa = dy.apparent_temperature_min && dy.apparent_temperature_min[k], fb = dy.apparent_temperature_max && dy.apparent_temperature_max[k];
    const det = [["Conditions", dk.text], ["Rain", `${pp ?? 0}%${dy.precipitation_sum[k] >= 0.1 ? ", " + pf(dy.precipitation_sum[k]) + " " + pfu : ""}`],
      ["Wind", `${wind(dy.wind_speed_10m_max[k])} ${wu()}${dy.wind_gusts_10m_max ? ", gusts " + wind(dy.wind_gusts_10m_max[k]) : ""}`], ["UV index", `${Math.round(dy.uv_index_max[k] || 0)}, ${uvName(dy.uv_index_max[k] || 0).toLowerCase()}`],
      ["Sunrise", tm(dy.sunrise[k])], ["Sunset", tm(dy.sunset[k])], fa != null && fb != null ? ["Feels like", `${deg(fa)} to ${deg(fb)}`] : null].filter(Boolean);
    return `<div class="day" role="button" tabindex="0" aria-expanded="false" data-day="${k}"><span class="dn">${k === 0 ? "Today" : dow(t)}</span><span class="dg">${glyph(gkind(dk.kind, 1), 30)}<span class="pp">${pp >= 20 ? pp + "%" : ""}</span></span><div class="rng"><b style="left:${l * 100}%;width:${w * 100}%;background-size:${100 / w}% 100%;background-position:${w < 1 ? l / (1 - w) * 100 : 0}% 0">${dot}</b></div><span class="lo">${deg(a)}</span><span class="hi">${deg(b)}</span></div>`
      + `<dl class="dd" hidden>${det.map(([x, y]) => `<div><dt>${x}</dt><dd>${esc(y)}</dd></div>`).join("")}</dl>`; });
  const uv = h.uv_index[i] ?? 0, uvl = uvName(uv);
  const vis = h.visibility[i] ?? 10000, visv = US() ? vis / 1609.34 : vis / 1000, pr = c.surface_pressure, p3 = h.surface_pressure[Math.min(i + 3, h.surface_pressure.length - 1)] - pr;
  const ps = US() ? (pr * 0.02953).toFixed(2) : Math.round(pr), pu = US() ? "inHg" : "hPa";
  const prec = dy.precipitation_sum[0], pr24 = h.precipitation.slice(i, i + 24).reduce((a, b) => a + b, 0);
  const aq = d.aqi && d.aqi.us_aqi, aql = aq <= 50 ? "Good" : aq <= 100 ? "Moderate" : aq <= 150 ? "Unhealthy for sensitive groups" : aq <= 200 ? "Unhealthy" : aq <= 300 ? "Very unhealthy" : "Hazardous";
  const fl = c.apparent_temperature - c.temperature_2m, flt = Math.abs(fl) < 1.5 ? "Similar to the actual temperature." : fl > 0 ? "Humidity makes it feel warmer." : "Wind makes it feel cooler.";
  const dew = h.dew_point_2m[i];
  const mo = moon(), fd = Math.round(US() ? fl * 9 / 5 : fl);
  const feels = Math.abs(fd) >= 3 ? `<div class="fl">Feels like ${deg(c.apparent_temperature)}</div>` : "";
  // the number in .n (never broken), its unit after it
  const tile = (l, big, sub, extra = "") => card(l, `<div class="big">${String(big).replace(/^([^<]+)/, '<span class="n">$1</span>')}</div>${extra}<div class="sub">${sub}</div>`);
  host.innerHTML = `<div class="hero"><div class="name">${esc(d.name || "My Location")}</div><div class="reg">${esc(pg.here ? "My Location" : d.region || "")}</div>${pg.here ? `<div class="loc">${esc(locNote(d.here))}</div>` : ""}<div class="temp">${deg(c.temperature_2m)}</div>
    <div class="cond">${cd.text}</div><div class="hl">H:${deg(dy.temperature_2m_max[0])}  L:${deg(dy.temperature_2m_min[0])}</div>${feels}${staleChip(d)}</div>
    ${alertsHtml(d)}
    ${nextHour(d)}
    ${card("Hourly forecast", `<div class="sum">${esc(summary(d, i))}</div><div class="hours">${hours.join("")}</div>`)}
    ${card("10-day forecast", days.join(""))}
    <div class="grid">
    ${tile("UV index", Math.round(uv), uvl + (dy.uv_index_max[0] ? `. Peak today ${Math.round(dy.uv_index_max[0])}.` : ""), `<div class="meter"><u style="left:${Math.min(uv / 11, 1) * 100}%"></u></div>`)}
    ${card(day ? "Sunset" : "Sunrise", `<div class="big tm">${tmBig(day ? dy.sunset[0] : dy.sunrise[mins(c.time) > mins(dy.sunset[0]) ? 1 : 0])}</div><canvas class="arc" width="320" height="140" data-r="${mins(dy.sunrise[0])}" data-s="${mins(dy.sunset[0])}" data-n="${mins(c.time)}"></canvas><div class="sub">${day ? "Sunrise" : "Sunset"}: ${tm(day ? dy.sunrise[0] : dy.sunset[0])}</div>`)}
    ${card("Wind", `<div class="cw"><div class="cmp"></div><em class="n">N</em><em class="e">E</em><em class="s">S</em><em class="w">W</em><div class="ar" style="transform:rotate(${(c.wind_direction_10m + 180) % 360}deg)"></div><div class="v">${wind(c.wind_speed_10m)}<small>${wu()}</small></div></div><div class="sub">From the ${DIR8[Math.round(c.wind_direction_10m / 45) % 8]}. Gusts up to ${wind(c.wind_gusts_10m)} ${wu()}.</div>`)}
    ${tile("Precipitation", `${pf(prec)}<small> ${pfu}</small>`, `${pf(pr24)} ${pfu} expected in the next 24 hours.`)}
    ${tile("Feels like", deg(c.apparent_temperature), flt)}
    ${tile("Humidity", `${Math.round(c.relative_humidity_2m)}<small>%</small>`, `The dew point is ${deg(dew)} right now.`)}
    ${tile("Visibility", `${visv >= 10 ? Math.round(visv) : visv.toFixed(1)}<small> ${US() ? "mi" : "km"}</small>`, visv >= (US() ? 6 : 10) ? "It's perfectly clear." : visv >= (US() ? 2 : 3) ? "Slightly hazy." : "Poor visibility.")}
    ${tile("Pressure", `${ps}<small> ${pu}</small>`, Math.abs(p3) < 1 ? "Steady." : p3 > 0 ? "Rising." : "Falling.")}
    ${card("Moon", `<div class="mn">${moonSvg(mo.frac)}<div class="big">${Math.round(mo.lit * 100)}<small>%</small></div></div><div class="sub">${mo.name}. ${mo.toFull === 0 ? "Full moon today." : `Full moon in ${mo.toFull} ${mo.toFull === 1 ? "day" : "days"}.`}</div>`)}
    ${aq != null ? tile("Air quality", aq, aql, `<div class="meter" style="background:linear-gradient(90deg,#5fd18a,#ffd60a 25%,#ff9f0a 45%,#ff453a 65%,#b04fff)"><u style="left:${Math.min(aq / 300, 1) * 100}%"></u></div>`) : ""}
    </div><div class="foot">${d.stale ? "Offline. Showing data from " + ago(d.fetchedAt) : "Updated " + ago(d.fetchedAt)}. Open-Meteo${(d.alerts || []).length ? ", National Weather Service" : ""}<br><button class="pk-tb" data-retry>Refresh</button></div>`;
  mini.innerHTML = `${esc(d.name || "My Location")} ${deg(c.temperature_2m)} <span>${cd.text}</span>`;
  const cv = $("canvas.arc", host); if (cv) arc(cv);
  pg.hero = $(".hero", host); pg.mini = mini; scrolled(pg);
}
// Why My Location cannot show, in words, or "" when it can (or is only waiting for its first answer).
function hereBlock(d) {
  if (!cfg.useHere) return "My Location is off in this app's settings.";
  if (!cfg.loc.enabled || (d && d.error === "location off")) return "Location is off on this phone.";
  if (cfg.loc.access === "deny" || (d && d.error === "denied")) return "Weather is not allowed to use your location.";
  return "";
}
// Old data says so under the hero (iOS shows nothing; Pixel a small line): offline, or not refreshed for an hour.
function staleChip(d) {
  const age = Date.now() - (d.fetchedAt || 0);
  if (!d.stale && age < 3600000) return "";
  return `<div class="stale" role="status"><b></b>${d.stale ? "Offline" : "Not updated"} · ${esc(ago(d.fetchedAt))}</div>`;
}
const tmBig = (t) => { const s = tm(t), m = / (AM|PM)$/.exec(s); return m ? `<span class="n">${s.slice(0, -3)}</span><small> ${m[1]}</small>` : s; };
// The line under "My Location": where the position came from, or the GPS progress while it refines.
function locNote(h) {
  if (!h) return "";
  if (h.locating) { const sv = h.locating.sv || {}; return sv.tracking ? `Finding your location, ${sv.tracking} satellites` : "Finding your location"; }
  if (h.source === "ip") return "Approximate, from your internet provider";
  if (h.source === "last") return h.approx ? "Last known location" : "";
  if (h.source === "tz") return "Approximate, from your time zone";
  if (h.source === "wifi") return "Wi-Fi location, refining";
  return "";
}
function arc(cv) {
  const x = cv.getContext("2d"), W = cv.width, H = cv.height, r = +cv.dataset.r, s = +cv.dataset.s, n = +cv.dataset.n, f = Math.min(Math.max((n - r) / (s - r), 0), 1), inDay = n >= r && n <= s;
  const pt = (u) => [12 + u * (W - 24), H - 18 - Math.sin(u * Math.PI) * (H - 40)];
  x.lineWidth = 3; x.strokeStyle = "rgba(255,255,255,.35)"; x.beginPath(); for (let u = 0; u <= 1.001; u += 0.02) { const [a, b] = pt(u); u ? x.lineTo(a, b) : x.moveTo(a, b); } x.stroke();
  x.strokeStyle = "rgba(255,255,255,.2)"; x.beginPath(); x.moveTo(0, H - 18); x.lineTo(W, H - 18); x.stroke();
  const [a, b] = pt(inDay ? f : n < r ? 0 : 1); x.fillStyle = "#fff"; x.shadowColor = "rgba(255,220,120,.9)"; x.shadowBlur = 12; x.beginPath(); x.arc(a, b, 7, 0, 6.3); x.fill();
}
function scrolled(pg) {   // header compression: transform and opacity only
  if (!pg.hero) return; const p = Math.min(pg.el.scrollTop / 170, 1);
  pg.hero.style.opacity = Math.max(1 - p * 1.5, 0); pg.hero.style.transform = `translate3d(0,${-p * 26}px,0) scale(${1 - p * 0.12})`;
  pg.mini.style.opacity = Math.min(Math.max((p - 0.55) * 2.5, 0), 1);
}

// ---- data and pages --------------------------------------------------------
const q = (pg, force) => pg.here ? (force || !pg.at ? "?locate=1" : "") : `?lat=${pg.lat}&lon=${pg.lon}&name=${encodeURIComponent(pg.name)}`;
function load(pg, force) {
  // My Location that may not be asked for (off here, Location off, not allowed): no request, the page says why
  if (pg.here && hereBlock(null)) { pg.data = pg.old = null; pg.at = 0; render(pg); if (pages[active] === pg) setSky(SKYDEF); return Promise.resolve(); }
  if (pg.busy || (!force && pg.at && Date.now() - pg.at < 5 * 60000)) return Promise.resolve();
  return (pg.busyP = loadNow(pg, force));
}
async function loadNow(pg, force) {
  pg.busy = true;
  // Not decided yet: this load is what puts the phone's permission sheet up, and the server waits for the answer (45 s at most)
  const asking = pg.here && cfg.loc.access === "ask";
  try { pg.data = await j("/api/weather" + q(pg, force), null, asking ? 60000 : 20000); pg.at = Date.now(); if (pg.data.error === "offline" && pg.old) pg.data = pg.old; else pg.old = pg.data; }
  catch { pg.data = pg.old || { error: "offline" }; }
  if (pg.data && !pg.data.error) keep(pg.id, pg.data);
  if (pg.here && pg.data && pg.data.error === "denied") { pg.old = null; try { localStorage.removeItem("weather.d.here"); } catch {} }
  if (asking) setTimeout(() => refreshPlaces().catch(() => {}), 0);   // the answer changes the settings row (and, refused, the pages)
  // A forecast from the phone's disk cache (cold start): the fresh one is on its way, fetch it in a moment.
  if (pg.data && pg.data.refreshing && !pg.again) pg.again = setTimeout(() => { pg.again = 0; pg.at = 0; load(pg); }, 2500);
  pg.busy = false; const t = pg.el.scrollTop; render(pg); pg.el.scrollTop = t; if (pages[active] === pg) setSky(pg.data && !pg.data.error ? scene(pg.data) : SKYDEF);
  if ($("#list.open")) rows();
  if (pg.here && pg.data && pg.data.here && pg.data.here.locating) follow(pg);
}
// While the GPS refines My Location, check its progress every 2 s (only while the app is visible, at most
// 100 s), update the note, and reload the page once the fix is in.
function follow(pg) {
  if (pg.follow) return;
  const t0 = Date.now();
  pg.follow = setInterval(async () => {
    if (document.hidden) return;
    let h = null;
    try { h = (await j("/api/location/here")).here; } catch {}
    const n = $(".loc", pg.el);
    if (h && h.locating && Date.now() - t0 < 100000) { if (n) n.textContent = locNote(h); return; }
    clearInterval(pg.follow); pg.follow = 0;
    if (h && pg.data && !pg.data.error && (h.source !== pg.data.here?.source || h.name !== pg.data.name)) { load(pg, true); refreshPlaces(); }
    else if (n) n.textContent = locNote(h && { ...h, locating: null });
  }, 2000);
}
const SKYDEF = { key: "def", grad: SKY["clear-night"], fx: "none", glow: 0, clouds: 0, light: "255,255,255" };
function mkPage(o) {
  const el = document.createElement("section"); el.className = "page"; el.innerHTML = `<div class="mini"></div><div class="in">${skeleton}</div>`;
  const pg = { ...o, el }; el.addEventListener("scroll", () => { if (!pg.r) pg.r = requestAnimationFrame(() => { pg.r = 0; scrolled(pg); }); }, { passive: true });
  el.addEventListener("click", (e) => { if (e.target.closest("[data-usehere]")) { useMyLocation(); return; }
    if (e.target.closest("[data-search]")) { openList(); setTimeout(() => qi.focus(), 300); return; }
    const al = e.target.closest("[data-alert]");
    if (al) { PK.haptic("tick"); al.classList.toggle("open"); al.setAttribute("aria-expanded", String(al.classList.contains("open"))); return; }
    const dr = e.target.closest("[data-day]");
    if (dr) { const dd = dr.nextElementSibling, open = dr.getAttribute("aria-expanded") !== "true"; PK.haptic("tick"); dr.setAttribute("aria-expanded", String(open)); if (dd) dd.hidden = !open; boxesDirty(); return; }
    if (e.target.closest("[data-retry]")) { $(".foot", el) && ($(".foot", el).firstChild.textContent = "Refreshing..."); refresh(pg); } });
  pull(pg);
  return pg;
}
// Pull to refresh (iOS and Pixel Weather): at the top of a page, a drag down below the shade's band (toppull.js takes
// the top 60 px) pulls the page after the finger, damped; past 70 px a lift refreshes, with a spinner while it loads.
// Transform only; the sideways city swipe and the hourly strip keep their own drags.
const reduce = () => { try { return document.documentElement.dataset.rm === "1" || matchMedia("(prefers-reduced-motion: reduce)").matches || localStorage.getItem("reduceMotion") === "1"; } catch { return false; } };
async function refresh(pg) { pg.at = 0; await load(pg, true); }
function pull(pg) {
  const el = pg.el; let s = null;
  const sp = document.createElement("div"); sp.className = "ptr"; sp.setAttribute("aria-hidden", "true"); el.prepend(sp);
  const inn = () => $(".in", el);
  const set = (y) => { const n = inn(); n.style.transform = y ? `translate3d(0,${y}px,0)` : ""; sp.style.transform = `translate3d(0,${y - 40}px,0) rotate(${y * 3}deg)`; sp.style.opacity = Math.min(y / 70, 1); };
  el.addEventListener("touchstart", (e) => {
    s = null;
    if (e.touches.length !== 1 || el.scrollTop > 0 || e.touches[0].clientY < 64 || e.target.closest(".hours")) return;
    s = { y: e.touches[0].clientY, x: e.touches[0].clientX, d: 0, on: false };
    inn().style.transition = sp.style.transition = "none";
  }, { passive: true });
  // Not passive: at the top, a drag down is the page's own (preventDefault), or WebKitGTK starts its native pan and
  // cancels the touches (seen on the phone 2026-11-18: the pull never moved). Drags up and sideways are left alone.
  el.addEventListener("touchmove", (e) => {
    if (!s) return;
    const dy = e.touches[0].clientY - s.y, dx = e.touches[0].clientX - s.x;
    if (e.cancelable && (s.on || (dy > 0 && Math.abs(dx) <= dy))) e.preventDefault();
    if (!s.on) { if (Math.abs(dx) > 8 && Math.abs(dx) > dy) { s = null; return; } if (dy < 8) { if (dy < -4) s = null; return; } s.on = true; s.y += 8; }
    s.d = Math.max(0, e.touches[0].clientY - s.y);
    const y = Math.min(s.d * 0.5, 110);
    if (y >= 70 && !s.armed) { s.armed = true; PK.haptic("tick"); } else if (y < 70) s.armed = false;
    set(y);
  }, { passive: false });
  const end = () => {
    if (!s) return; const st = s; s = null; if (!st.on) return;
    const go = Math.min(st.d * 0.5, 110) >= 70, ease = reduce() ? "none" : "transform .32s cubic-bezier(.2,.8,.2,1), opacity .2s";
    inn().style.transition = sp.style.transition = ease;
    // a load already on its way (My Location waiting for a fix) counts: the ring spins until it lands
    if (go) { set(56); sp.classList.add("spin"); pg.at = 0; (pg.busy && pg.busyP ? pg.busyP : load(pg, true)).finally(() => { sp.classList.remove("spin"); inn().style.transition = sp.style.transition = ease; set(0); }); }
    else set(0);
  };
  el.addEventListener("touchend", end, { passive: true }); el.addEventListener("touchcancel", end, { passive: true });
}
// My Location is the first page while it can be shown (or will ask for its first answer). When it cannot (switched off
// in the settings, Location off, Weather not allowed), it is left out if there are saved places, and otherwise stays as
// the one page that says why and offers the flow. The page in view stays in view when the list changes.
const hereOk = () => cfg.useHere && cfg.loc.enabled && cfg.loc.access !== "deny";
function sync(places, here) {
  const cur = pages[active] && pages[active].id;
  const want = [...(hereOk() || !places.length ? [{ id: "here", here: true, name: here ? here.name : "My Location" }] : []), ...places];
  pages = want.map((o) => { const old = pages.find((p) => p.id === o.id); return old || mkPage(o); });
  const pager = $("#pager"); [...pager.children].forEach((c) => { if (!pages.some((p) => p.el === c)) c.remove(); });
  pages.forEach((p, k) => { if (pager.children[k] !== p.el) pager.insertBefore(p.el, pager.children[k] || null); });
  const k = pages.findIndex((p) => p.id === cur);
  if (k >= 0 && k !== active) goto(k); else { active = Math.max(0, Math.min(active, pages.length - 1)); dots(); near(); }
  if (k < 0 && pages[active]) { const p = $("#pager"); p.scrollTo({ left: active * p.clientWidth }); const d = pages[active].data; setSky(d && !d.error && !(pages[active].here && hereBlock(d)) ? scene(d) : SKYDEF); }
}
const near = () => [active, active + 1, active - 1].forEach((k) => pages[k] && load(pages[k]));
const dots = () => { $("#dots").innerHTML = pages.map((_, k) => `<i class="${k === active ? "on" : ""}"></i>`).join(""); };
function goto(k, smooth) { const p = $("#pager"); swipe.stop(); p.style.scrollSnapType = "none"; p.scrollTo({ left: k * p.clientWidth }); p.style.scrollSnapType = ""; active = k; dots(); near(); const d = pages[k].data; setSky(d && !d.error ? scene(d) : SKYDEF); }
// A sideways swipe moves to the next or previous city, and the app decides where it lands (#203, owner 11-15: the
// page slid a quarter of the way and stopped). WebKitGTK's own pan and scroll snap were not reliable here: a drag left
// the pager between two cities, or snapped it back whatever the flick's speed. So once a touch turns sideways the pager
// stops scrolling natively (.drive: overflow hidden, no snap), follows the finger from here, and on the lift goes to
// the next city for a flick or a drag past halfway, else back, starting at the finger's speed. A touchcancel counts as
// a lift, and a pager found resting between two cities with no finger down is taken to the nearer one.
// The hourly strip scrolls sideways itself, and the places list has its own gestures, so neither counts.
const swipe = (() => {
  const pg = $("#pager");
  let s = null, anim = 0, idle = 0;
  const W = () => pg.clientWidth || 1, last = () => pages.length - 1;
  const still = () => { try { return document.documentElement.dataset.rm === "1" || matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { return false; } };
  const stop = () => { if (anim) cancelAnimationFrame(anim); anim = 0; pg.classList.remove("drive"); };
  function land(k, v) {                       // v: the finger's speed along the pager, px per ms (0 = none)
    k = Math.max(0, Math.min(last(), k));
    if (anim) cancelAnimationFrame(anim);
    const from = pg.scrollLeft, to = k * W(), d = to - from;
    pg.classList.add("drive");
    if (Math.abs(d) < 1 || still()) { pg.scrollLeft = to; anim = 0; pg.classList.remove("drive"); return; }
    // ease-out cubic leaves at 3 d / T: T is chosen so the page leaves the finger at the finger's speed
    const T = Math.max(180, Math.min(420, 3 * Math.abs(d) / Math.max(Math.abs(v || 0), 0.9))), t0 = performance.now();
    const step = (now) => {
      const p = Math.min((now - t0) / T, 1), e = 1 - Math.pow(1 - p, 3);
      pg.scrollLeft = from + d * e;
      if (p < 1) { anim = requestAnimationFrame(step); return; }
      pg.scrollLeft = to; anim = 0; pg.classList.remove("drive");
    };
    anim = requestAnimationFrame(step);
  }
  pg.addEventListener("touchstart", (e) => {
    s = null;
    if (e.touches.length !== 1 || (e.target.closest && e.target.closest(".hours, #list"))) return;
    const t = e.touches[0], moving = !!anim;
    if (anim) { cancelAnimationFrame(anim); anim = 0; }             // a finger catches a page on its way
    s = { x: t.clientX, y: t.clientY, left: pg.scrollLeft, base: Math.round(pg.scrollLeft / W()), dir: moving ? "x" : "", pts: [[t.clientX, performance.now()]] };
  }, { passive: true });
  pg.addEventListener("touchmove", (e) => {
    if (!s || e.touches.length !== 1) return;
    const t = e.touches[0], dx = t.clientX - s.x, dy = t.clientY - s.y;
    if (!s.dir) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      s.dir = Math.abs(dx) > Math.abs(dy) * 1.2 ? "x" : "y";
      if (s.dir === "x") { s.x = t.clientX; s.left = pg.scrollLeft; }   // no jump when the drag takes hold
    }
    if (s.dir !== "x") return;
    pg.classList.add("drive");
    let want = s.left - (t.clientX - s.x);
    const max = last() * W();
    if (want < 0) want *= 0.35; else if (want > max) want = max + (want - max) * 0.35;   // scrollLeft clamps: the ends just resist
    pg.scrollLeft = want;
    s.pts.push([t.clientX, performance.now()]); if (s.pts.length > 6) s.pts.shift();
  }, { passive: true });
  const lift = (e) => {
    if (!s) return;
    const st = s; s = null;
    if (st.dir !== "x") { if (st.dir === "") settleSoon(); return; }
    const t = e.changedTouches && e.changedTouches[0], now = performance.now();
    if (t) st.pts.push([t.clientX, now]);
    // speed over the last 100 ms of the drag (px per ms; negative = towards the next city)
    const a = st.pts.find((p) => now - p[1] <= 100) || st.pts[0], b = st.pts[st.pts.length - 1];
    const v = b[1] > a[1] ? (b[0] - a[0]) / (b[1] - a[1]) : 0, moved = b[0] - st.x;
    let k = Math.round(pg.scrollLeft / W());                          // past halfway
    if (Math.abs(v) > 0.3 && Math.abs(moved) > 12) k = st.base + (v < 0 ? 1 : -1);   // a flick
    k = Math.max(st.base - 1, Math.min(st.base + 1, k));
    k = Math.max(0, Math.min(last(), k));
    if (k !== active) PK.haptic("tick");
    land(k, v);
  };
  pg.addEventListener("touchend", lift, { passive: true });
  pg.addEventListener("touchcancel", lift, { passive: true });
  // the pager at rest between two cities, with no finger down and nothing moving it: go to the nearer one
  function settleSoon() {
    clearTimeout(idle);
    idle = setTimeout(() => { if (s || anim) return; const w = W(), off = pg.scrollLeft - Math.round(pg.scrollLeft / w) * w; if (Math.abs(off) > 1) land(Math.round(pg.scrollLeft / w), 0); }, 160);
  }
  pg.addEventListener("scroll", () => { if (!s && !anim) settleSoon(); }, { passive: true });
  return { stop, land };
})();
let sr = 0;
$("#pager").addEventListener("scroll", () => { if (sr) return; sr = requestAnimationFrame(() => { sr = 0; const p = $("#pager"), k = Math.round(p.scrollLeft / p.clientWidth);
  if (k !== active && pages[k]) { active = k; dots(); near(); const d = pages[k].data; setSky(d && !d.error && d.current ? scene(d) : SKYDEF); try { localStorage.setItem("weather.ui", JSON.stringify({ id: pages[k].id })); } catch {} } }); }, { passive: true });

// ---- places list -----------------------------------------------------------
const lst = $("#list"), qi = $("#q");
const ICON = { up: '<svg class="pk-i" viewBox="0 0 24 24"><path d="M12 19V5M6 11l6-6 6 6"/></svg>', x: '<svg class="pk-i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  plus: '<svg class="pk-i add" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>' };
function rows() {
  if (qi.value.trim().length >= 2) return;
  $("#rows").innerHTML = pages.map((p, k) => { const d = p.data && !p.data.error ? p.data : null, s = d ? scene(d) : null;
    return `<div class="row-wrap"><button class="row" data-go="${k}" style="background:${s ? `linear-gradient(135deg,${s.grad[0]},${s.grad[2]})` : "#3a4a63"}"><div class="t"><b>${esc(d && d.name || p.name)}</b><span>${p.here ? "My Location" : esc(p.region || "")}${d ? " · " + cond(d.current.weather_code).text : ""}</span></div><span class="tp">${d ? deg(d.current.temperature_2m) : "--"}</span></button>${p.here || k < 2 ? "" : `<button class="pk-ib up" data-up="${esc(p.id)}" aria-label="Move up">${ICON.up}</button>`}${p.here ? "" : `<button class="pk-ib rm" data-rm="${esc(p.id)}" data-name="${esc(d && d.name || p.name)}" aria-label="Remove">${ICON.x}</button>`}</div>`; }).join("");
}
let unListBack = null;
const openList = () => { qi.value = ""; rows(); lst.classList.add("open"); lst.setAttribute("aria-hidden", "false"); pages.forEach((p) => load(p)); bar();
  if (!unListBack) unListBack = PK.onBack(() => { unListBack = null; closeList(); }); };   // Back closes the list
const closeList = () => { lst.classList.remove("open"); lst.setAttribute("aria-hidden", "true"); qi.blur(); bar();
  if (unListBack) { const u = unListBack; unListBack = null; u(); } };
$("#listBtn").onclick = openList; $("#closeList").onclick = closeList;
async function refreshPlaces(goId) {
  const r = await j("/api/weather/places"); units = r.units; applyCfg(r); keepBoot(r);
  sync(r.places, r.here); if (goId) { const k = pages.findIndex((p) => p.id === goId); if (k >= 0) goto(k); } rows(); unitsUI(); settingsUI(r);
  return r;
}
function applyCfg(r) {
  if (!r || !r.loc) return;
  const was = hereOk();
  cfg = { useHere: r.useHere !== false, loc: { enabled: !!r.loc.enabled, access: r.loc.access || "ask" } };
  if (was !== hereOk()) { const pg = pages.find((p) => p.here); if (pg) { pg.at = 0; if (!hereOk()) { pg.data = pg.old = null; try { localStorage.removeItem("weather.d.here"); } catch {} } } }
}
// The settings under the places list: "Use my current location" says what it does now, or what stands in the way.
function settingsUI(r) {
  const on = hereOk() && cfg.loc.access === "allow";
  $("#hereSw").checked = cfg.useHere && hereOk();
  $("#hereDetail").textContent = !cfg.useHere ? "Off. Only your saved places show"
    : !cfg.loc.enabled ? "Location is off on this phone. Turn this on to set it up"
    : cfg.loc.access === "deny" ? "Weather is not allowed to use your location. Turn this on to allow it"
    : cfg.loc.access === "ask" ? "On. Weather will ask for your location"
    : `On. ${r && r.here && r.here.name ? r.here.name + " shows" : "The weather where you are shows"} first when you open Weather`;
  gpsBtn.hidden = !on;
  if (r) {
    $("#alertsSw").checked = r.alerts !== false;
    $("#alertsSw").closest(".set").classList.toggle("off", r.alerts === false);
    $("#nSevere").checked = !r.notify || r.notify.severe !== false;
    $("#nAdv").checked = !!(r.notify && r.notify.advisories);
  }
}
// "Use my current location" (the settings row, and the button on a My Location page that cannot show): turns it on in
// this app, then takes the owner through what is missing with the phone's own screens: Location off -> Settings >
// Location (the switch); Weather refused -> Settings > Location with Weather's row open; not decided -> the phone's
// permission sheet (asking for the position as Weather puts it up). Back in Weather, the visibility change below reads
// the settings again and goes to My Location once it works.
let pendingHere = false;
const navTo = (b) => fetch("/api/navigate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) }).catch(() => {});
async function useMyLocation() {
  PK.haptic("click");
  let r = await j("/api/weather/places", { useHere: true }).catch(() => null);
  if (!r) { PK.toast("Couldn't change it. Try again"); settingsUI(null); return; }
  applyCfg(r); settingsUI(r);
  if (!r.loc.enabled) {
    if (await PK.confirm("Turn on Location?", { ok: "Open Location settings", detail: "Location is off on this phone. Turn it on in Settings, then come back to Weather. The GPS runs only while an app asks." })) { pendingHere = true; navTo({ view: "settings", section: "location", app: "weather" }); }
    return refreshPlaces().catch(() => {});
  }
  if (r.loc.access === "deny") {
    if (await PK.confirm("Allow Weather to use your location?", { ok: "Open Location settings", detail: "Weather is not allowed to use your location. In Settings, Location, Apps, set Weather to While using, then come back." })) { pendingHere = true; navTo({ view: "settings", section: "location", app: "weather" }); }
    return refreshPlaces().catch(() => {});
  }
  // allowed, or not decided yet: ask for the position as Weather (the phone's sheet shows when it has not decided)
  if (r.loc.access === "ask") $("#hereDetail").textContent = "Answer the question on screen";
  const h = await j("/api/location/here", null, 60000).catch(() => null);
  await afterGrant(h && h.ok);
  if (h && h.code === "denied") PK.toast("Weather was not allowed to use your location");
}
async function afterGrant(ok) {
  await refreshPlaces(ok || hereOk() ? "here" : null).catch(() => {});
  const pg = pages.find((p) => p.here);
  if (pg && hereOk()) { closeList(); load(pg, true); }
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && pendingHere) { pendingHere = false; afterGrant(false); } });
$("#hereSw").addEventListener("change", async (e) => {
  if (e.target.checked) { e.target.checked = false; useMyLocation(); return; }
  PK.haptic("click");
  const r = await j("/api/weather/places", { useHere: false }).catch(() => null);
  if (!r) { e.target.checked = true; PK.toast("Couldn't change it. Try again"); return; }
  try { localStorage.removeItem("weather.d.here"); } catch {}
  await refreshPlaces().catch(() => {});
});
// Which alerts notify (shell/weather.mjs planAlerts has the rules), and the phone's own page for Weather's banners
$("#nSevere").addEventListener("change", (e) => { PK.haptic("click"); j("/api/weather/places", { notify: { severe: e.target.checked } }).catch(() => PK.toast("Couldn't change it. Try again")); });
$("#nAdv").addEventListener("change", (e) => { PK.haptic("click"); j("/api/weather/places", { notify: { advisories: e.target.checked } }).catch(() => PK.toast("Couldn't change it. Try again")); });
$("#notifMore").addEventListener("click", () => { PK.haptic("tick"); navTo({ view: "settings", section: "notifications", app: "phone-weather" }); });
$("#rows").addEventListener("click", async (e) => {
  const rm = e.target.closest("[data-rm]"), go = e.target.closest("[data-go]");
  const up = e.target.closest("[data-up]");
  if (up) { const ids = pages.filter((p) => !p.here).map((p) => p.id), k = ids.indexOf(up.dataset.up); if (k > 0) { [ids[k - 1], ids[k]] = [ids[k], ids[k - 1]]; await j("/api/weather/places", { order: ids }); await refreshPlaces(); } return; }
  if (rm) {
    if (!(await PK.confirm(`Remove ${rm.dataset.name || "this place"}?`, { ok: "Remove", danger: true }))) return;
    PK.haptic("click");
    try { await j("/api/weather/places", { remove: rm.dataset.rm }); await refreshPlaces(); } catch { PK.toast("Couldn't remove it. Try again"); }
  }
  else if (go) { closeList(); goto(+go.dataset.go); }
  else if (e.target.closest("[data-add]")) { const b = e.target.closest("[data-add]"), a = JSON.parse(b.dataset.add); await j("/api/weather/places", { add: a }); qi.value = ""; await refreshPlaces(`${a.lat},${a.lon}`); closeList(); }
});
// "My Location" from the GPS: only when asked (the GPS runs for about a minute, then stops).
const gpsBtn = $("#gpsBtn");
gpsBtn.hidden = true;   // shown by settingsUI while My Location is on and allowed
gpsBtn.addEventListener("click", async () => {
  gpsBtn.disabled = true; gpsBtn.textContent = "Finding your location";
  const t0 = Date.now();
  const tick = setInterval(async () => {   // progress while the call below waits for the fix
    const s = await j("/api/location").catch(() => null), sv = s && s.sv;
    gpsBtn.textContent = `Finding your location (${Math.round((Date.now() - t0) / 1000)} s` + (sv && sv.in_view ? `, ${sv.tracking} of ${sv.in_view} satellites)` : ")");
  }, 2000);
  const r = await j("/api/location/fix", { maxAge: 0, wait: 75 }, 90000).catch(() => null);
  clearInterval(tick); gpsBtn.disabled = false;
  if (r && r.fix) gpsBtn.textContent = "Updated, accurate to " + Math.round(r.fix.accuracy_m || 0) + " m";
  else gpsBtn.textContent = "No GPS fix yet (indoors?). Using the best known location";
  await refreshPlaces(); if (pages[0]) load(pages[0], true);
  setTimeout(() => { gpsBtn.textContent = "Update My Location from GPS"; }, 4000);
});
let qt = 0;
qi.addEventListener("focus", () => setTimeout(() => qi.scrollIntoView({ block: "start" }), 250));
qi.addEventListener("input", () => { clearTimeout(qt); const v = qi.value.trim(); if (v.length < 2) return rows(); qt = setTimeout(async () => {
  $("#rows").innerHTML = '<div class="pk-spin"></div>'; const r = await j("/api/weather/search?q=" + encodeURIComponent(v)).catch(() => ({ results: [], error: "offline" }));
  if (qi.value.trim() !== v) return;
  $("#rows").innerHTML = r.results.length ? `<div class="pk-group">${r.results.map((x) => `<button class="pk-row" data-add="${esc(JSON.stringify(x))}"><span class="pk-main"><span class="pk-label">${esc(x.name)}</span><div class="pk-detail">${esc(x.region)}</div></span>${ICON.plus}</button>`).join("")}</div>` : `<div class="note">${r.error ? "Search needs a network connection." : "No cities found."}</div>`; }, 320); });
const unitsUI = () => document.querySelectorAll("#units button").forEach((b) => b.classList.toggle("pk-on", b.dataset.u === units));
$("#units").addEventListener("click", async (e) => { const u = e.target.dataset.u; if (!u || u === units) return; units = u; unitsUI(); PK.haptic("click"); await j("/api/weather/places", { units: u });
  pages.forEach((p) => { if (p.data && !p.data.error) { const t = p.el.scrollTop; render(p); p.el.scrollTop = t; } }); rows(); });

// ---- start -----------------------------------------------------------------
// Every page as it was last shown, painted before anything is fetched, so a cold open shows the places, the units and
// the page left last time at once, with no skeleton and no jump (the server's answers replace them a moment later).
// Kept in this app's storage: the places list and units ("weather.boot") and each place's last forecast ("weather.d.<id>").
const LS = { get: (k) => { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };
function keep(id, d) { LS.set("weather.d." + id, { ...d, keptAt: Date.now() }); }
function keepBoot(r) {
  LS.set("weather.boot", { units: r.units, places: r.places, here: r.here ? { name: r.here.name } : null, cfg });
  try { for (let k = localStorage.length - 1; k >= 0; k--) { const key = localStorage.key(k); if (/^weather\.d\./.test(key) && key !== "weather.d.here" && !r.places.some((p) => "weather.d." + p.id === key)) localStorage.removeItem(key); } } catch {}
}
function instant() {
  const b = LS.get("weather.boot"), old = LS.get("weather.here");
  if (old && !LS.get("weather.d.here")) LS.set("weather.d.here", old);       // the key before 2026-11-18
  if (b && b.units) units = b.units;
  if (b && b.cfg && b.cfg.loc) cfg = b.cfg;
  sync(b && Array.isArray(b.places) ? b.places : [], b && b.here);
  for (const pg of pages) {
    const d = LS.get("weather.d." + pg.id);
    if (!d || !d.current || Date.now() - (d.keptAt || 0) > 12 * 3600 * 1000 || pg.data) continue;
    pg.data = pg.old = d; render(pg);
  }
  // My Location first when it can show (2026-11-25, the owner: "your current location as the default thing that shows
  // up when you open it"); else the page left last time
  const k = hereOk() ? 0 : saved.id ? pages.findIndex((p) => p.id === saved.id) : 0;
  if (k > 0) goto(k); else { const d = pages[0] && pages[0].data; if (d) setSky(scene(d)); }
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) pages.forEach((p, k) => { if (Math.abs(k - active) <= 1 && p.at && Date.now() - p.at > 15 * 60000) load(p, true); }); });
setInterval(() => { if (!document.hidden) pages.forEach((p, k) => { if (Math.abs(k - active) <= 1 && p.at && Date.now() - p.at > 15 * 60000) load(p, true); }); }, 60000);
(async () => {
  setSky(SKYDEF);
  try { if (!linkPlace()) instant(); } catch {}
  await probe();
  try { await refreshPlaces(); } catch { if (!pages.length) sync([], null); }
  const want = linkPlace() || (hereOk() ? "here" : saved.id);     // a link (the home widget's tap) wins, then My Location, then the page left last time
  if (want) { const k = pages.findIndex((p) => p.id === want); if (k > 0 || (k === 0 && active !== 0)) goto(k); }
})();
// A link to a place (issue #1045): #place=here (My Location) or #place=<id>, from the home screen's weather widget
// (navigate {view:"app", app:"weather", link:"place=here"}). An open Weather gets it as a hash change (app-bridge.js).
function linkPlace() { const m = /(?:^#|&)place=([^&]+)/.exec(location.hash); try { return m ? decodeURIComponent(m[1]) : null; } catch { return null; } }
addEventListener("hashchange", () => {
  const id = linkPlace(), k = id ? pages.findIndex((p) => p.id === id) : -1;
  if (k < 0) return;
  if (lst.classList.contains("open")) closeList();
  goto(k);
});

// Severe weather alerts on or off (board #80)
$("#alertsSw").addEventListener("change", async (e) => { PK.haptic("click"); e.target.closest(".set").classList.toggle("off", !e.target.checked); await j("/api/weather/places", { alerts: e.target.checked }); pages.forEach((pg) => load(pg, true)); });
