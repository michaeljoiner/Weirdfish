import { frost } from "./boxblur.js";
import { wallCopy, wallCopyNow } from "./wallcopy.js";
import { time as fmtTime } from "./timefmt.js";   // 12 or 24-hour (#150)
import { createAsk } from "./ask.js";              // asking and tasks in the same sheet (docs/ASK.md)
// System search (like Spotlight): a pull down anywhere on the home screen below the top edge opens it with
// the field focused and the keyboard up. Results appear as you type, all local:
//   - an answer line: arithmetic ("12*7+3", "15% of 80") and units ("5 km in mi", "70 f to c", "2 gb in mb")
//   - apps, ranked by name (exact, prefix, word prefix, initials, substring, fuzzy letters in order) and
//     recent use (launches from the grid and from here, kept in this page's localStorage "sr.use")
//   - Settings pages and switches (the index below), recent agent chats (GET /api/threads, once per opening)
//   - files in ~/Pictures and ~/Downloads by name (GET /api/search/files, shell/searchfiles.mjs, debounced)
//   - Contacts (name, company, number, email), Calendar (events from 30 days back to 6 months ahead), Reminders and
//     Notes (GET /api/notes/search, debounced with the files): board #71. The first three are read once per opening,
//     on the first query of 2 or more characters; a row opens its app at that item (helpers.launchAt: #contact=,
//     #date=&event=, #item=, #note=), with the app's own icon.
//   - "Search the web" as the last row (opens the browser only when tapped)
//   - asking (ask.js, docs/ASK.md): an action row for device commands, an Ask row for questions and requests, the
//     conversation with answers streaming in, tasks with their live steps and Stop, and a mic in the field
// With an empty field it shows Suggestions (most used apps) and recent chats. Nothing runs while closed:
// no timers, no listeners beyond the input's own, one passive click listener that counts launches and
// phone-kb-inset (sent by phone-shell.py only when the keyboard comes or goes).
// app.js creates it with createSearch(helpers) and drives the pull (homePull).
//   helpers: { el, api, haptic, apps() -> [{key, name, info?}], iconOf(key) -> Node|null,
//              launch(key, fromEl), launchAt?(key, hash, fromEl), openSettings(section), openThread?(id) }
//   returns  { open(), close(), isOpen(), back(), pull(dy), endPull(open) }
//   pull(dy): the finger is pulling down dy px on the home screen; the view follows it (fades in and
//   slides down). endPull(true) opens it from where it is, endPull(false) lets it go back.

// Settings: [section, title, words that find it]
const SETTINGS = [
  ["wifi", "Wi-Fi", "wireless network internet ssid hotspot connect"],
  ["bluetooth", "Bluetooth", "headphones pair devices earbuds speaker"],
  ["location", "Location", "gps position map geoclue"],
  ["notifications", "Notifications", "do not disturb dnd quiet hours schedule banners alerts"],
  ["notifications", "Do not disturb", "dnd quiet silence focus schedule bedtime"],
  ["alarms", "Alarms", "clock alarm sound snooze timer wake"],
  ["haptics", "Haptics", "vibration vibrate feedback keyboard"],
  ["security", "Security", "lock screen pin passcode password"],
  ["appearance", "Appearance", "theme dark light mode accent wallpaper icons font text size reduce motion glass"],
  ["wallpaper", "Wallpaper", "background picture photo live dim blur"],
  ["effects", "Reduce motion", "animation accessibility"],
  ["effects", "Glass and motion", "liquid glass blur transparency frosted animation"],
  ["icons", "Home screen", "home screen appearance icons icon shape size style original tinted dark glass names labels columns grid 5"],
  ["themes", "Themes", "theme colours colors dark light graphite midnight tron"],
  ["textsize", "Text and display size", "font bigger smaller zoom scale"],
  ["datetime", "Date & time", "time zone clock timezone automatic"],
  ["reset", "Reset", "factory reset erase wipe phone"],
  ["display", "Display", "brightness auto brightness rotation always on aod tap to wake scale size refresh"],
  ["display", "Night light", "warm color blue light evening temperature"],
  ["display", "Always-on display", "aod clock screen off"],
  ["display", "Display size", "scale zoom bigger smaller text"],
  ["battery", "Battery", "charge saver power screen timeout sleep usage limit 80"],
  ["battery", "Battery saver", "low power mode"],
  ["battery", "Battery use", "drain apps usage cpu"],
  ["screentime", "Screen time", "usage limits apps today hours"],
  ["memory", "Memory", "ram freeze background apps zram free up"],
  ["updates", "Software update", "upgrade pacman packages system update"],
  ["storage", "Storage", "disk space free used clear cache files"],
  ["defaults", "Default apps", "browser open with video music images pdf"],
  ["history", "History", "undo changes snapshots revert"],
  ["agents", "Agents", "sign in login claude codex opencode openrouter antigravity gemini"],
  ["assistant", "Voice and wake word", "assistant agents voice wake word wake phrase custom phrases tune speech hey ok computer agent assistant name rename tts spoken replies"],
  ["about", "About", "model version kernel ip address uptime licences licenses open source gpl source code attributions"],
];

const CSS = `
/* iOS style: the home screen stays visible and still under a translucent pane (owner, 2026-10-19: the grid never
   moves, not even when the keyboard comes up: #app keeps its height while search is open, html.sr-open). The pane
   is a frosted snapshot (.sr-snap, drawn when the pull starts, see drawSnap) under a tint of the theme's --bg
   (.sr-bg), both from Settings > Appearance > Glass; at Glass 0 a plain tint. */
#search { position: fixed; inset: 0; z-index: 65; color: var(--text); display: flex; flex-direction: column;
  padding: calc(52px * var(--u)) calc(16px * var(--u)) 0; visibility: hidden; touch-action: pan-y; }
#search.live { visibility: visible; }
/* Only an open pane takes touches. While a pull or a close is in flight (or a pull whose touchend got lost left it
   half drawn, 2026-10-21) the pages under it keep their swipes and the next pull down still starts. */
#search:not(.open) { pointer-events: none; }
/* search.js paintM() writes opacity and transform of these four from the progress (no CSS transitions). */
#search .sr-snap, #search .sr-bg, #search .sr-bar, #search .sr-list { opacity: 0; }
#search .sr-snap { position: absolute; left: 0; top: 0; width: 100%; height: 100%; }
#search .sr-bg { position: absolute; inset: 0; background: color-mix(in srgb, var(--bg) 84%, transparent); }
html[data-glass] #search .sr-bg { background: color-mix(in srgb, var(--bg) 52%, transparent); }
html[data-glass="light"] #search .sr-bg { background: color-mix(in srgb, var(--bg) 58%, transparent); }
#search .sr-bar, #search .sr-list { position: relative; }
#search.live > * { will-change: transform, opacity; }
#search.live .sr-snap, #search.live .sr-bg { will-change: opacity; }
html.sr-open #app { bottom: auto; height: var(--sr-h, 100%); }
/* The keyboard covers the bottom of the home window while search is open (phone-shell.py fit_home): the
   results end above it (--sr-kb, from the phone-kb-inset event, 2026-10-21). */
#search { padding-bottom: var(--sr-kb, 0px); }
/* Results sit on a glass panel (the trays' look): mostly opaque, so text keeps 4.5:1 over any grid or wallpaper. */
#search .sr-list:not(.idle) { flex: 0 1 auto; min-height: 0; margin: calc(12px * var(--u)) calc(-6px * var(--u)) calc(12px * var(--u)); padding: calc(4px * var(--u)) calc(8px * var(--u)) calc(10px * var(--u));
  border-radius: var(--radius-card); background: color-mix(in srgb, var(--surface) 92%, transparent); border: 1px solid var(--border-2); }
html[data-glass] #search .sr-list:not(.idle) { background: var(--glass-tint), color-mix(in srgb, var(--surface) var(--glass-tray), transparent); border-color: var(--glass-rim-color); box-shadow: var(--glass-edge-shadow); }
#search .sr-sugg { padding: calc(10px * var(--u)) calc(6px * var(--u)); border-radius: var(--radius-card); background: color-mix(in srgb, var(--surface) 70%, transparent); }
html[data-glass] #search .sr-sugg { background: var(--glass-tint), color-mix(in srgb, var(--surface) var(--glass-fill-w), transparent); box-shadow: var(--glass-edge-shadow); }
#search .sr-head { color: var(--text-dim-2); }
#search .sr-list.idle { touch-action: none; }
/* Empty state: the list spans the whole screen width (its overflow would clip a card that sticks out of it),
   so the recent apps card sits 8 px from each screen edge with room for its shadow, as on iOS. */
#search .sr-list.idle { margin-left: calc(-16px * var(--u)); margin-right: calc(-16px * var(--u)); padding-left: calc(8px * var(--u)); padding-right: calc(8px * var(--u)); max-width: none; }
#search .sr-bar { display: flex; gap: calc(10px * var(--u)); align-items: center; }
#search .sr-field { flex: 1; min-width: 0; display: flex; align-items: center; gap: calc(8px * var(--u)); height: calc(44px * var(--u)); padding: 0 calc(6px * var(--u)) 0 calc(14px * var(--u));
  background: var(--surface-2); border-radius: var(--radius-pill); }
#search .sr-field svg { width: calc(18px * var(--u)); height: calc(18px * var(--u)); flex: none; color: var(--text-dim); }
#search input { flex: 1; min-width: 0; background: none; border: 0; outline: 0; color: var(--text); font: inherit; font-size: calc(16px * var(--t)); user-select: text; -webkit-user-select: text; }
#search input::-webkit-search-cancel-button { display: none; }
#search .sr-clear { flex: none; width: calc(32px * var(--u)); height: calc(32px * var(--u)); border-radius: 50%; display: grid; place-items: center; color: var(--text-dim); }
#search .sr-clear { position: relative; }
#search .sr-clear::before { content: ""; position: absolute; inset: calc(50% - 22px); }       /* a 44 px hit box (#523) */
#search .sr-clear[hidden] { display: none; }
#search .sr-cancel { flex: none; height: calc(44px * var(--u)); padding: 0 calc(4px * var(--u)); color: var(--text-dim-2); font-size: calc(15px * var(--t-nav, min(var(--t), 1.35))); }
#search .sr-list { flex: 1; overflow-y: auto; -webkit-overflow-scrolling: touch; overscroll-behavior: contain; padding: calc(10px * var(--u)) 0 calc(24px * var(--u)); }
#search .sr-head { font-size: calc(12px * var(--t)); color: var(--text-dim); text-transform: var(--label-transform); letter-spacing: var(--label-tracking);
  margin: calc(14px * var(--u)) calc(4px * var(--u)) calc(6px * var(--u)); }
#search .sr-row { display: flex; align-items: center; gap: calc(12px * var(--u)); width: 100%; min-height: calc(52px * var(--u)); padding: calc(6px * var(--u)) calc(6px * var(--u));
  border-radius: var(--radius-sm); text-align: left; min-width: 0; }
/* A long subtitle must ellipsize, not widen the list past the screen (it pushed Cancel off the edge). */
#search .sr-bar, #search .sr-list { min-width: 0; max-width: 100%; align-self: stretch; }   /* full width, never shrink-wrapped and centred */
#search .sr-row:active, #search .sr-row.top { background: var(--surface-2); }
#search .sr-ic { width: calc(40px * var(--u)); height: calc(40px * var(--u)); flex: none; display: grid; place-items: center; border-radius: calc(11px * var(--u));
  overflow: hidden; background: var(--surface-2); color: var(--text-dim-2); }
#search .sr-ic .app-icon { width: 100% !important; height: 100% !important; margin: 0 !important; }
#search .sr-ic svg { width: calc(20px * var(--u)); height: calc(20px * var(--u)); }
#search .sr-ic .sr-logo { width: calc(22px * var(--u)); height: calc(22px * var(--u)); background: currentColor; -webkit-mask: var(--m) center / contain no-repeat; mask: var(--m) center / contain no-repeat; }
#search .sr-t { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: calc(2px * var(--u)); }
#search .sr-t b { font-weight: 500; font-size: calc(15px * var(--t)); overflow: hidden; overflow-wrap: break-word; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
#search .sr-t span { font-size: calc(12.5px * var(--t)); color: var(--text-dim); overflow: hidden; overflow-wrap: break-word; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
#search .sr-ans { display: flex; flex-direction: column; gap: calc(2px * var(--u)); padding: calc(12px * var(--u)) calc(10px * var(--u)); margin-top: calc(8px * var(--u));
  border-radius: var(--radius-md); background: var(--surface-2); text-align: left; width: 100%; }
#search .sr-ans b { font-size: calc(26px * var(--t)); font-weight: 600; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
#search .sr-ans span { font-size: calc(12.5px * var(--t)); color: var(--text-dim); }
#search .sr-sugg { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: calc(6px * var(--u)) calc(4px * var(--u)); }
#search .sr-app { display: flex; flex-direction: column; align-items: center; gap: calc(6px * var(--u)); padding: calc(6px * var(--u)) 0; border-radius: var(--radius-sm); min-width: 0; }
#search .sr-app:active { background: var(--surface-2); }
#search .sr-app .sr-ic { width: calc(54px * var(--u)); height: calc(54px * var(--u)); border-radius: calc(15px * var(--u)); }
#search .sr-app i { font-style: normal; font-size: calc(11.5px * min(var(--t), 1.15)); color: var(--text-dim-2); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#search .sr-empty { color: var(--text-dim); text-align: center; margin-top: calc(40px * var(--u)); font-size: calc(14px * var(--t)); }
`;
const ICON = {
  find: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-2.7 1.1V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-2.7-1.1l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.6 1.6 0 0 0 3.6 15H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.1-2.7l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.6 1.6 0 0 0 9.7 4V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 2.7 1.1l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0 1.1 2.7H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1.3z"/></svg>',
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z"/></svg>',
  image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="M5 18l5-5 3 3 2.5-2.5L20 18"/></svg>',
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>',
  web: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.6 2.4 3.9 5.2 3.9 8.5s-1.3 6.1-3.9 8.5c-2.6-2.4-3.9-5.2-3.9-8.5s1.3-6.1 3.9-8.5z"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M7 7l10 10M17 7L7 17"/></svg>',
};

// ---------- ranking ----------
const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const words = (t) => t.split(/[\s\-_.()/:]+/).filter(Boolean);
// Letters of q in order inside t, scored by how tight they are (0 = no match). "sttg" finds Settings.
function fuzzy(q, t) {
  let i = 0, gaps = 0, last = -1;
  for (let j = 0; j < t.length && i < q.length; j++) {
    if (t[j] !== q[i]) continue;
    if (last >= 0) gaps += j - last - 1;
    last = j; i++;
  }
  if (i < q.length || q.length < 2) return 0;
  return Math.max(1, 30 - gaps * 2);
}
// Score a candidate against the query: exact > prefix > word prefix > initials > substring > keywords > fuzzy.
function score(q, title, kw) {
  const t = norm(title);
  if (!q) return 1;
  if (t === q) return 100;
  if (t.startsWith(q)) return 90 - Math.min(10, t.length - q.length) * 0.5;
  const ws = words(t);
  if (ws.some((w) => w.startsWith(q))) return 75;
  if (q.length >= 2 && ws.length >= 2 && ws.map((w) => w[0]).join("").startsWith(q)) return 65;
  if (q.length >= 3 && t.includes(q)) return 50;      // two letters inside a word match too much
  const k = norm(kw);
  if (k && words(k).some((w) => w.startsWith(q))) return 35;
  // all query words found somewhere ("night warm", "dark mode")
  const parts = q.split(/\s+/).filter(Boolean);
  if (parts.length > 1 && parts.every((p) => t.includes(p) || k.includes(p))) return 30;
  return fuzzy(q, t);
}

// ---------- recent use ----------
// {key: [count, last ms]}, at most 60 apps; the boost fades over two weeks.
const USE_KEY = "sr.use";
function loadUse() { try { return JSON.parse(localStorage.getItem(USE_KEY) || "{}") || {}; } catch (e) { return {}; } }
function noteUse(key) {
  if (!key || key.startsWith("folder:")) return;
  const u = loadUse();
  const e = u[key] || [0, 0];
  u[key] = [Math.min(999, e[0] + 1), Date.now()];
  const keys = Object.keys(u);
  if (keys.length > 60) { keys.sort((a, b) => u[a][1] - u[b][1]); for (const k of keys.slice(0, keys.length - 60)) delete u[k]; }
  try { localStorage.setItem(USE_KEY, JSON.stringify(u)); } catch (e2) { /* no storage */ }
}
function useBoost(u, key) {
  const e = u[key];
  if (!e) return 0;
  const age = (Date.now() - e[1]) / 86400000;
  return Math.min(14, 3 * Math.log2(1 + e[0])) * Math.max(0.2, 1 - age / 14);
}

// ---------- answers: arithmetic and units ----------
// A tiny parser (no eval): numbers, + - * / ^ %, parentheses, "x" and "×" for times, "÷" for divide,
// and "N% of M". Returns null unless the text is an expression with at least one operator.
function calc(src) {
  let s = src.toLowerCase().replace(/,/g, "").replace(/[×x]/g, "*").replace(/÷/g, "/").replace(/\s+/g, "");
  const of = /^([\d.]+)%of([\d.]+)$/.exec(s);
  if (of) return { v: (parseFloat(of[1]) / 100) * parseFloat(of[2]), expr: src.trim() };
  if (!/^[\d.+\-*/^%()]+$/.test(s) || !/\d[+\-*/^%(]|\)|[+\-*/^]\d/.test(s.replace(/^-/, ""))) return null;
  let i = 0;
  const peek = () => s[i];
  function num() {
    if (peek() === "(") { i++; const v = add(); if (s[i++] !== ")") throw 0; return v; }
    if (peek() === "-") { i++; return -num(); }
    const m = /^\d*\.?\d+(e[+-]?\d+)?/.exec(s.slice(i));
    if (!m) throw 0;
    i += m[0].length;
    let v = parseFloat(m[0]);
    if (peek() === "%") { i++; v /= 100; }
    return v;
  }
  function pow() { const b = num(); if (peek() === "^") { i++; return Math.pow(b, pow()); } return b; }
  function mul() { let v = pow(); while (peek() === "*" || peek() === "/") { const o = s[i++]; const r = pow(); v = o === "*" ? v * r : v / r; } return v; }
  function add() { let v = mul(); while (peek() === "+" || peek() === "-") { const o = s[i++]; const r = mul(); v = o === "+" ? v + r : v - r; } return v; }
  try { const v = add(); if (i !== s.length || !isFinite(v)) return null; return { v, expr: src.trim() }; } catch (e) { return null; }
}
// unit -> [dimension, factor to the base unit]; temperature is handled apart.
const UNITS = {};
const defU = (dim, f, ...names) => { for (const n of names) UNITS[n] = [dim, f]; };
defU("len", 0.001, "mm", "millimeter", "millimeters"); defU("len", 0.01, "cm", "centimeter", "centimeters"); defU("len", 1, "m", "meter", "meters", "metre", "metres");
defU("len", 1000, "km", "kilometer", "kilometers"); defU("len", 0.0254, "in", "inch", "inches", "\""); defU("len", 0.3048, "ft", "foot", "feet", "'");
defU("len", 0.9144, "yd", "yard", "yards"); defU("len", 1609.344, "mi", "mile", "miles");
defU("mass", 1, "g", "gram", "grams"); defU("mass", 1000, "kg", "kilo", "kilos", "kilogram", "kilograms"); defU("mass", 0.001, "mg");
defU("mass", 453.59237, "lb", "lbs", "pound", "pounds"); defU("mass", 28.349523125, "oz", "ounce", "ounces");
defU("vol", 1, "ml", "milliliter", "milliliters"); defU("vol", 1000, "l", "liter", "liters", "litre", "litres");
defU("vol", 3785.411784, "gal", "gallon", "gallons"); defU("vol", 29.5735295625, "floz"); defU("vol", 236.5882365, "cup", "cups");
defU("data", 1, "b", "byte", "bytes"); defU("data", 1e3, "kb"); defU("data", 1e6, "mb"); defU("data", 1e9, "gb"); defU("data", 1e12, "tb");
defU("data", 1024, "kib"); defU("data", 1048576, "mib"); defU("data", 1073741824, "gib");
defU("time", 1, "s", "sec", "secs", "second", "seconds"); defU("time", 60, "min", "mins", "minute", "minutes"); defU("time", 3600, "h", "hr", "hrs", "hour", "hours");
defU("time", 86400, "d", "day", "days"); defU("time", 604800, "wk", "week", "weeks");
defU("speed", 1, "m/s", "mps"); defU("speed", 1 / 3.6, "km/h", "kmh", "kph"); defU("speed", 0.44704, "mph");
const TEMP = { c: "c", "°c": "c", celsius: "c", f: "f", "°f": "f", fahrenheit: "f", k: "k", kelvin: "k" };
const fmt = (v) => {
  if (!isFinite(v)) return String(v);
  const a = Math.abs(v);
  if (a !== 0 && (a >= 1e12 || a < 1e-6)) return v.toExponential(4).replace(/\.?0+e/, "e");
  return Number(v.toPrecision(10)).toLocaleString("en-US", { maximumFractionDigits: 6 });
};
function convert(src) {
  const m = /^\s*(-?[\d.,]+)\s*([a-z°"'/]+)\s+(?:to|in|as|=)\s+([a-z°"'/]+)\s*$/i.exec(src);
  if (!m) return null;
  const v = parseFloat(m[1].replace(/,/g, ""));
  const a = m[2].toLowerCase(), b = m[3].toLowerCase();
  if (!isFinite(v)) return null;
  if (TEMP[a] && TEMP[b]) {
    const toC = { c: (x) => x, f: (x) => (x - 32) * 5 / 9, k: (x) => x - 273.15 }, fromC = { c: (x) => x, f: (x) => x * 9 / 5 + 32, k: (x) => x + 273.15 };
    return { text: fmt(fromC[TEMP[b]](toC[TEMP[a]](v))) + " °" + TEMP[b].toUpperCase(), sub: fmt(v) + " °" + TEMP[a].toUpperCase() };
  }
  const ua = UNITS[a], ub = UNITS[b];
  if (!ua || !ub || ua[0] !== ub[0]) return null;
  return { text: fmt((v * ua[1]) / ub[1]) + " " + m[3], sub: fmt(v) + " " + m[2] };
}
function answer(q) {
  const c = convert(q);
  if (c) return c;
  const r = calc(q);
  if (r) return { text: "= " + fmt(r.v), sub: r.expr };
  return null;
}

export function createSearch(d) {
  const { el, api, haptic } = d;
  const call = (path, body) => Promise.resolve().then(() => api(path, body)).catch(() => null);
  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.append(style);
  const root = el("div");
  root.id = "search";
  root.setAttribute("aria-hidden", "true");
  const field = el("label", "sr-field");
  field.innerHTML = ICON.find;
  const input = el("input");
  input.type = "search";
  input.placeholder = "Search or ask";
  input.setAttribute("autocomplete", "off");
  input.setAttribute("autocapitalize", "off");
  input.setAttribute("spellcheck", "false");
  input.setAttribute("enterkeyhint", "go");
  const clear = el("button", "sr-clear");
  clear.type = "button";
  clear.innerHTML = ICON.x;
  clear.setAttribute("aria-label", "Clear");
  clear.hidden = true;
  field.append(input, clear);
  const host = (m) => { try { window.webkit.messageHandlers.host.postMessage(JSON.stringify(m)); } catch (e) { /* not hosted */ } };
  const ask = createAsk({ el, api, haptic, input, list: null, close: () => close(), open: () => open(), render: (k) => render(k), isOpen: () => isOpen(),
    openThread: d.openThread, host });
  field.append(ask.mic);
  const cancel = el("button", "sr-cancel", "Cancel");
  const bar = el("div", "sr-bar");
  bar.dataset.part = "search-bar"; field.dataset.part = "search-field";   // mod hooks (docs/MODS.md)
  bar.append(field, cancel);
  const list = el("div", "sr-list");
  ask.setList(list);
  const bg = el("div", "sr-bg");
  root.append(bg, bar, list);
  // A tap on the pane outside the field and the results closes search (the empty list is its own zone, below).
  bg.addEventListener("click", () => { haptic("tick"); close(); });
  document.body.append(root);

  // Launches from the home grid count as recent use (button.app carries its key in _key, app.js makeTile).
  document.addEventListener("click", (e) => {
    const b = e.target && e.target.closest && e.target.closest("button.app");
    if (b && b._key && !root.contains(b)) noteUse(b._key);
  }, { capture: true, passive: true });

  let threads = [], first = null, threadsKey = "", shownKey = null, fetching = null;
  // Recent chats are read when the pull starts, so the list is complete on the first frame of the
  // open; the answer only redraws an open list when it changed, after the open motion (220 ms).
  function loadThreads() {
    if (!d.openThread || fetching) return fetching;
    fetching = call("/api/threads").then((r) => {
      const t = (r && r.threads) || [];
      const key = JSON.stringify(t.slice(0, 8).map((x) => [x.id, x.title, x.last && x.last.text]));
      if (key !== threadsKey) { threadsKey = key; threads = t; return true; }
      return false;
    }).finally(() => { setTimeout(() => { fetching = null; }, 2000); });
    return fetching;
  }

  // Files: asked once the typing pauses (120 ms), only for 2 or more characters; a late answer for an old
  // query is dropped.
  let files = [], filesQ = "", fileTimer = 0;
  function askFiles(q) {
    clearTimeout(fileTimer);
    if (q.length < 2) { files = []; filesQ = q; return; }
    if (q === filesQ) return;
    fileTimer = setTimeout(async () => {
      const r = await call("/api/search/files?q=" + encodeURIComponent(q));
      if (norm(input.value.trim()) !== q) return;
      files = (r && Array.isArray(r.files)) ? r.files : [];
      filesQ = q;
      if (isOpen()) render(true);
    }, 120);
  }

  // Contacts, calendar and reminders: read once per opening (the first query of 2+ characters), searched here.
  let items = null, itemsP = null;
  function loadItems() {
    if (items || itemsP || !d.launchAt) return;
    const now = Date.now();
    itemsP = Promise.all([call("/api/contacts"), call("/api/calendar/events?from=" + (now - 30 * 864e5) + "&to=" + (now + 182 * 864e5)), call("/api/reminders")]).then(([c, e, r]) => {
      items = { contacts: (c && c.items) || [], events: (e && e.events) || [], reminders: (r && r.items) || [], lists: (r && r.lists) || [] };
      itemsP = null;
      if (isOpen() && norm(input.value.trim()).length >= 2) render(true);
    });
  }
  let notes = [], notesQ = "";
  async function askNotes(q) {
    if (!d.launchAt || q.length < 2) { notes = []; notesQ = q; return; }
    const r = await call("/api/notes/search?q=" + encodeURIComponent(q));
    if (norm(input.value.trim()) !== q) return;
    notes = (r && Array.isArray(r.notes)) ? r.notes : [];
    notesQ = q;
    if (isOpen()) render(true);
  }
  // a word that starts with the query, as Spotlight ("ter" finds "Terminal", not "Quarterly"); from 4 letters anywhere
  const has = (q, ...fields) => fields.some((f) => { if (!f) return false; const t = norm(f); return q.length >= 4 ? t.includes(q) : words(t).some((w) => w.startsWith(q)); });
  const digits = (s) => String(s || "").replace(/\D/g, "");
  function itemRows(q) {
    const out = [];
    if (!items || !d.launchAt) return out;
    const open = (app, hash) => (ic) => { noteUse(app); if (d.motionLaunch && d.motionLaunch(app)) { d.launchAt(app, hash, ic); setTimeout(close, d.motionGrow || 400); } else { close(); d.launchAt(app, hash, ic); } };
    const icon = (app) => d.iconOf(app) || ICON.file;
    const qd = digits(q);
    const people = items.contacts.map((c) => ({ c, s: Math.max(score(q, c.name || "", c.org || ""), has(q, c.org, ...(c.emails || []).map((e) => e.email)) ? 25 : 0,
      qd.length >= 3 && (c.phones || []).some((p) => digits(p.number).includes(qd)) ? 30 : 0) })).filter((x) => x.s >= 20).sort((a, b) => b.s - a.s).slice(0, 3);
    out.push(["Contacts", people.map(({ c }) => rowEl(icon("phone"), c.name || "Contact", [c.org, c.phones && c.phones[0] && c.phones[0].number].filter(Boolean).join(" · "), open("phone", "#contact=" + encodeURIComponent(c.id))))]);
    const now = Date.now(), seen = new Set(), up = (t) => (t >= now - 864e5 ? 1 : 0);
    const evs = items.events.filter((e) => has(q, e.title, e.location)).map((e) => ({ e, t: typeof e.start === "number" ? e.start : new Date(e.start + "T00:00").getTime() }))
      .sort((a, b) => up(b.t) - up(a.t) || (up(a.t) ? a.t - b.t : b.t - a.t))          // coming ones first, soonest first
      .filter(({ e }) => !seen.has(e.id) && seen.add(e.id)).slice(0, 3);
    const when = (e, t) => { const d0 = new Date(t); return d0.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }) + (e.allDay ? "" : ", " + fmtTime(d0)); };
    const ymd = (t) => { const x = new Date(t); return x.getFullYear() + "-" + String(x.getMonth() + 1).padStart(2, "0") + "-" + String(x.getDate()).padStart(2, "0"); };
    out.push(["Calendar", evs.map(({ e, t }) => rowEl(icon("calendar"), e.title || "Event", [when(e, t), e.location].filter(Boolean).join(" · "),
      open("calendar", "#date=" + ymd(t) + "&event=" + encodeURIComponent(e.id) + "&occ=" + e.occ)))]);
    const listName = (id) => (items.lists.find((l) => l.id === id) || {}).name || "Reminders";
    const rems = items.reminders.filter((r) => has(q, r.title, r.notes)).sort((a, b) => (a.done - b.done) || (a.due || "9").localeCompare(b.due || "9")).slice(0, 3);
    out.push(["Reminders", rems.map((r) => rowEl(icon("reminders"), r.title, [r.done ? "Completed" : r.due ? "Due " + new Date(r.due + "T00:00").toLocaleDateString([], { month: "short", day: "numeric" }) : "", listName(r.list)].filter(Boolean).join(" · "),
      open("reminders", "#item=" + encodeURIComponent(r.id))))]);
    if (notesQ === q) out.push(["Notes", notes.slice(0, 3).map((n) => rowEl(icon("notes"), n.title || "Note", (n.snippet || n.preview || "").replace(/\s+/g, " ").slice(0, 80), open("notes", "#note=" + encodeURIComponent(n.id))))]);
    return out;
  }

  function rowEl(icon, title, sub, act) {
    const b = el("button", "sr-row");
    const ic = el("span", "sr-ic");
    if (typeof icon === "string") ic.innerHTML = icon; else if (icon) ic.append(icon);
    const t = el("span", "sr-t");
    t.append(el("b", "", title));
    if (sub) t.append(el("span", "", sub));
    b.append(ic, t);
    b.onclick = () => { haptic("tap"); act(ic); };
    return b;
  }
  function appCell(a) {
    const b = el("button", "sr-app");
    const ic = el("span", "sr-ic");
    const node = d.iconOf(a.key);
    if (node) ic.append(node);
    b.append(ic, el("i", "", a.name));
    b.onclick = () => { haptic("tap"); go(a.key, ic); };
    return b;
  }
  // An app with its own window grows out of its result on the shell's motion layer (shell/motion.py): search
  // closes under that layer once it covers the screen (applaunch: closed first, the pane and the keyboard
  // vanished in one frame and the home window resized in view).
  function go(key, ic) {
    noteUse(key);
    if (d.motionLaunch && d.motionLaunch(key)) { d.launch(key, ic); setTimeout(close, d.motionGrow || 400); return; }
    close(); d.launch(key, ic);
  }

  // Chat rows: the agent's logo (theme/agents/<id>.svg as a mask) and "Agent · last message".
  const AGENT = { opencode: "OpenCode", openrouter: "OpenRouter", claude: "Claude", codex: "Codex", antigravity: "Gemini" };
  function chatIcon(agent) {
    if (!AGENT[agent]) return ICON.chat;
    const m = el("span", "sr-logo");
    m.style.setProperty("--m", "url(/theme/agents/" + agent + ".svg)");
    return m;
  }
  function chatSub(t) {
    const name = AGENT[t.agent] || t.agent || "";
    const last = t.last && t.last.text ? t.last.text.replace(/\s+/g, " ").slice(0, 80) : "";
    return [name, last].filter(Boolean).join(" · ");
  }
  const ago = (ms) => {
    const s = (Date.now() - ms) / 1000;
    if (s < 3600) return Math.max(1, Math.round(s / 60)) + " min ago";
    if (s < 86400) return Math.round(s / 3600) + " h ago";
    return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
  };

  function render(keepScroll) {
    const raw = input.value.trim();
    const q = norm(raw);
    const top = keepScroll ? list.scrollTop : 0;
    list.textContent = "";
    first = null;
    shownKey = threadsKey;
    clear.hidden = !raw;
    const use = loadUse();
    const all = d.apps();
    const add = (head, items) => {
      if (!items.length) return;
      if (head) list.append(el("div", "sr-head", head));
      for (const it of items) { list.append(it); if (!first && it.classList.contains("sr-row")) { first = it; it.classList.add("top"); } }
    };
    const convEl = ask.conv(!!q);
    if (!q && convEl) {
      // a conversation is going on: it is the sheet (no recent apps under it)
      list.classList.remove("idle");
      list.append(convEl);
      if (keepScroll) list.scrollTop = top;
      return;
    }
    if (!q) {
      // Owner (2026-10-19): only one row of recent apps, the rest of the screen is room to swipe search away.
      let sugg = all.filter((a) => use[a.key]).sort((x, y) => useBoost(use, y.key) - useBoost(use, x.key)).slice(0, 4);
      if (sugg.length < 4) sugg = [...sugg, ...all.filter((a) => !sugg.includes(a)).slice(0, 4 - sugg.length)];
      list.classList.add("idle");
      if (sugg.length) {
        list.append(el("div", "sr-head", "Recent apps"));
        const g = el("div", "sr-sugg");
        for (const a of sugg) g.append(appCell(a));
        list.append(g);
      }
      return;
    }
    list.classList.remove("idle");
    if (convEl) list.append(convEl);
    const ar = ask.rows(raw);
    add("", ar.top);
    const ans = answer(raw);
    if (ans) {
      const b = el("button", "sr-ans");
      const hint = el("span", "", ans.sub + "  ·  tap to copy");
      b.append(el("b", "", ans.text), hint);
      // A refused copy says so in the hint (#147: it was an unhandled rejection). A copy that worked is shown by the
      // system's Copied chip or the keyboard strip, so the hint no longer says "Copied" too (issue #1343).
      const say = (t) => { hint.textContent = ans.sub + "  ·  " + t; clearTimeout(b._t); b._t = setTimeout(() => { hint.textContent = ans.sub + "  ·  tap to copy"; }, 1500); };
      b.onclick = () => {
        haptic("tick");
        let p = null;
        try { p = navigator.clipboard.writeText(ans.text.replace(/^= /, "")); } catch (e) { p = Promise.reject(e); }
        Promise.resolve(p).then(() => {}, () => say("Could not copy"));
      };
      list.append(b);
    }
    const apps = all.map((a) => {
      const s = score(q, a.name, a.info || "");
      return { a, s: s > 0 ? s + useBoost(use, a.key) : 0 };
    }).filter((x) => x.s > 0).sort((x, y) => y.s - x.s || x.a.name.localeCompare(y.a.name)).slice(0, 8);
    add("Apps", apps.map(({ a }) => rowEl(d.iconOf(a.key), a.name, a.info && a.info !== a.name ? a.info : "", (ic) => go(a.key, ic))));
    const sets = SETTINGS.map(([sec, title, kw]) => ({ sec, title, s: score(q, title, kw) })).filter((x) => x.s >= 20)
      .sort((x, y) => y.s - x.s).slice(0, 5);
    add("Settings", sets.map((x) => rowEl(ICON.gear, x.title, "Settings", () => { close(); d.openSettings(x.sec); })));
    if (q.length >= 2) { loadItems(); for (const [head, rows] of itemRows(q)) add(head, rows); }
    if (d.openThread) {
      const chats = threads.filter((t) => t.last).map((t) => ({ t, s: Math.max(score(q, t.title || "", ""), norm(t.last.text).includes(q) ? 30 : 0) }))
        .filter((x) => x.s >= 20).sort((x, y) => y.s - x.s).slice(0, 4);
      add("Chats", chats.map(({ t }) => rowEl(chatIcon(t.agent), t.title || "Chat", chatSub(t), () => { close(); d.openThread(t.id); })));
    }
    if (filesQ === q) {
      add("Files", files.slice(0, 6).map((f) => rowEl(/\.(jpe?g|png|webp|gif|heic|avif)$/i.test(f.name) ? ICON.image : ICON.file, f.name,
        f.dir + (f.mtime ? " · " + ago(f.mtime) : ""), () => { close(); call("/api/search/open", { path: f.path }); })));
    }
    add("", ar.bottom);
    add("", [rowEl(ICON.web, "Search the web for “" + raw + "”", "Browser", () => { close(); call("/api/open", { url: "https://duckduckgo.com/?q=" + encodeURIComponent(raw) }); })]);
    if (keepScroll) list.scrollTop = top;
  }

  let notesTimer = 0;
  input.addEventListener("input", () => {
    render(false);
    ask.onInput(input.value);
    const q = norm(input.value.trim());
    askFiles(q);
    clearTimeout(notesTimer); notesTimer = setTimeout(() => askNotes(q), 150);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && ask.enter(input.value)) e.preventDefault();
    else if (e.key === "Enter" && first) first.click();
    else if (e.key === "Escape") close();
  });
  clear.onclick = (e) => { e.preventDefault(); haptic("tick"); input.value = ""; input.dispatchEvent(new Event("input")); input.focus(); };
  cancel.onclick = () => { haptic("tick"); close(); };
  // ---------- motion (owner, 2026-10-19: seamless at any speed, both ways) ----------
  // One progress value p drives everything (0 closed, 1 open, a little over 1 rubber-bands): the frosted
  // snapshot and tint fade with p, the field and results fade and slide with p. While a finger is on it p is
  // the finger's travel over PULL_DIST, written once per frame from the newest sample; on release one spring
  // takes p from where it is with the finger's velocity, so a reversal or a slow release never steps. The
  // keyboard comes up with the open, one frame after the spring starts, and slides up alongside the pane, as on
  // iOS (2026-10-21, issue #536; it used to wait for the spring to rest, about 0.4 s, because it shrank the
  // window then and its arrival cost a 75-160 ms frame; now it covers the window, osk-over). It is sent away as
  // the close begins. The frost is a snapshot
  // drawn when the pull starts (wallpaper and the icons on screen, on a small canvas, blurred, scaled up): a
  // live backdrop blur re-blurred the whole screen every frame. Only transform and opacity change per frame.
  const PULL_DIST = 150;                  // css px of finger travel for p = 1
  const SP = { k: 420, c: 38 };           // spring: quick, a hint under critical damping (2 * sqrt(k) = 41)
  const SP_CLOSE = { k: 260, c: 32 };     // close: critically damped (2 * sqrt(260) = 32), fades in about 200 ms
  const M = { p: 0, v: 0, sy: 0, vy: 0, target: 0, mode: "idle", raf: 0, last: 0, painted: NaN, sp: NaN, touchT: 0, st: null };
  const snap = el("canvas", "sr-snap");
  root.prepend(snap);
  const rmOn = () => document.documentElement.dataset.rm === "1" || matchMedia("(prefers-reduced-motion: reduce)").matches;
  const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
  function paintM() {
    if (M.p === M.painted && M.sy === M.sp) return;
    M.painted = M.p; M.sp = M.sy;
    const p = Math.max(0, M.p), q = clamp01(p), e = q * q * (3 - 2 * q);
    const bo = e.toFixed(3);
    if (snap.style.opacity !== bo) { snap.style.opacity = bo; bg.style.opacity = bo; }
    const c = clamp01((q - 0.15) / 0.85), ce = c * c * (3 - 2 * c);
    const over = p > 1 ? 24 * (1 - 1 / (1 + (p - 1) * 2)) : 0;           // rubber band past open
    const dir = M.up ? -1 : 1;
    const y = rmOn() ? 0 : ((1 - q) * -28 + over) * dir + M.sy;
    const tr = "translate3d(0," + y.toFixed(2) + "px,0)", op = ce.toFixed(3);
    bar.style.transform = list.style.transform = tr;
    bar.style.opacity = list.style.opacity = op;
  }
  function live(on) {
    if (on === root.classList.contains("live")) return;
    root.classList.toggle("live", on);
    if (!on) { snap.style.opacity = bg.style.opacity = bar.style.opacity = list.style.opacity = "0"; M.painted = NaN; }
  }
  // Frame stats for /api/ui-text motionHome (srDrag, srOpen, srClose): gaps between frames, and for drags the
  // lag from the newest touch sample to the frame that drew it.
  function stStart(kind) { M.st = { kind, t0: performance.now(), prev: 0, gaps: [], lag: 0, lagMax: 0, n: 0 }; }
  function stFrame(now) {
    const s = M.st;
    if (!s) return;
    if (s.prev) s.gaps.push(Math.round((now - s.prev) * 10) / 10);
    s.prev = now;
    if (s.kind === "srDrag" && M.touchT) { const l = now - M.touchT; s.lag += l; s.n++; if (l > s.lagMax) s.lagMax = l; }
  }
  function stDone() {
    const s = M.st;
    M.st = null;
    if (!s || !d.motion) return;
    const g = s.gaps.slice().sort((a, b) => a - b);
    d.motion[s.kind] = { frames: s.gaps.length + 1, ms: Math.round(performance.now() - s.t0), longestGapMs: g.length ? g[g.length - 1] : 0,
      p95GapMs: g.length ? g[Math.min(g.length - 1, Math.floor(g.length * 0.95))] : 0, over12: g.filter((x) => x > 12).length,
      gapsMs: s.gaps.slice(0, 120).join(" "), lagAvg: s.n ? Math.round(s.lag / s.n * 10) / 10 : undefined, lagMax: s.n ? Math.round(s.lagMax * 10) / 10 : undefined };
  }
  function tick(now) {
    M.raf = 0;
    M.tickAt = performance.now();
    stFrame(now);
    if (M.mode === "spring") {
      const dt = Math.min(Math.max((now - M.last) / 1000, 0), 1 / 30);
      M.last = now;
      const n = Math.max(1, Math.ceil(dt / 0.004)), h = dt / n;
      for (let i = 0; i < n; i++) {
        const sp = M.spring || SP;
        M.v += (-sp.k * (M.p - M.target) - sp.c * M.v) * h; M.p += M.v * h;
        M.vy += (-sp.k * M.sy - sp.c * M.vy) * h; M.sy += M.vy * h;
      }
      if (!Number.isFinite(M.p) || !Number.isFinite(M.sy) ||
        (Math.abs(M.p - M.target) < 0.002 && Math.abs(M.v) < 0.02 && Math.abs(M.sy) < 0.3 && Math.abs(M.vy) < 5)) {
        M.p = M.target; M.v = 0; M.sy = 0; M.vy = 0; M.mode = "idle";
        if (M.target === 0) M.up = false;      // closed: the next open comes from above unless a swipe up starts it
      }
    }
    paintM();
    if (M.mode === "spring") M.raf = requestAnimationFrame(tick);
    else if (M.mode === "idle") rested();
  }
  const kick = () => { if (!M.raf) { M.last = performance.now(); M.raf = requestAnimationFrame(tick); } };
  // Every spring starts its own frame loop. The dismiss drag (dz) paints through a one-off frame held in M.raf too, and
  // a lift that came in the same frame as the last move found that frame pending, so kick() started no loop and the
  // pane stayed half faded with the spring never run (searchhang lane, 2026-11-18: the owner's "hung mid animation").
  function springTo(target, v, kind, spring) {
    M.spring = spring || null;
    M.target = target;
    M.v = Math.max(-40, Math.min(40, Number.isFinite(v) ? v : 0));
    M.mode = "spring";
    M.springT0 = M.tickAt = performance.now();
    if (M.st) stDone();
    stStart(kind || (target > 0 ? "srOpen" : "srClose"));
    live(true);
    if (M.raf) { cancelAnimationFrame(M.raf); M.raf = 0; }
    kick();
    guard();
  }
  // Watchdog: every motion ends fully open or fully closed in bounded time. A spring that got no frame for 400 ms
  // (frames starved: the page hidden or throttled, a lost frame request) or still runs after 1.5 s jumps to its end;
  // a drag that heard nothing from its finger for 4 s (a touchend and pointercancel both lost) goes back to the
  // nearer end, as cancelPull does. Hidden pages finish at once. Count and last reason: motionHome.srWatchdog.
  let guardT = 0;
  function guard() { if (!guardT) guardT = setInterval(watch, 200); }
  function watch() {
    const now = performance.now();
    if (M.mode === "idle") { clearInterval(guardT); guardT = 0; return; }
    if (M.mode === "spring" && (document.hidden || now - M.tickAt > 400 || now - M.springT0 > 1500))
      settleNow(document.hidden ? "hidden" : now - M.tickAt > 400 ? "no frames" : "slow spring");
    else if (M.mode === "drag" && now - (M.inputAt || 0) > 4000) {
      wdNote("stale drag");
      dz = null;
      springTo(isOpen() ? 1 : 0, 0, isOpen() ? "srOpen" : "srClose");
    }
  }
  function wdNote(why) {
    if (!d.motion) return;
    const w = d.motion.srWatchdog || (d.motion.srWatchdog = { n: 0 });
    w.n++; w.why = why; w.at = new Date().toISOString(); w.target = M.target; w.p = Math.round(M.p * 1000) / 1000;
  }
  function settleNow(why) {
    wdNote(why);
    if (M.raf) { cancelAnimationFrame(M.raf); M.raf = 0; }
    M.p = M.target; M.v = 0; M.sy = 0; M.vy = 0; M.mode = "idle";
    if (M.target === 0) M.up = false;
    paintM();
    rested();
  }
  document.addEventListener("visibilitychange", () => { if (document.hidden && M.mode === "spring") settleNow("hidden"); });
  function rested() {
    stDone();
    if (M.target > 0) {
      // Open and still. The field took focus and the keyboard was asked for at the start of the open (kbUp); only
      // if that did not happen (focus moved meanwhile) it happens now. The covered height the shell reported
      // during the spring is applied now (no relayout of the pane mid-spring).
      if (document.activeElement !== input) kbUp();
      setKb();
    } else {
      // Closed and still (the keyboard was sent away when the close began, see close()).
      live(false);
      root.classList.remove("pull");
      kbOver(false);
      freeze(false);
      setKb();
    }
  }

  // Frost snapshot: the wallpaper and what is on screen of the home page, blurred by frost() (boxblur.js);
  // .sr-snap is the half-resolution result.
  let vpW = window.innerWidth, vpH = window.innerHeight;
  window.addEventListener("resize", () => { vpW = window.innerWidth; vpH = window.innerHeight; });
  const SNAP_T = { wall: 0, rects: 0, cached: false };
  let snapSig = "", snapH = "";
  function drawSnap() {
    const t0 = performance.now();
    try { drawSnap_(); } finally {
      if (d.motion) d.motion.srSnap = { ms: Math.round((performance.now() - t0) * 10) / 10, wallMs: Math.round(SNAP_T.wall * 10) / 10,
        rectsMs: Math.round(SNAP_T.rects * 10) / 10, wallCached: SNAP_T.cached };
    }
  }
  function drawSnap_() {
    const W = vpW || window.innerWidth, H = parseFloat(document.documentElement.style.getPropertyValue("--sr-h")) || vpH || window.innerHeight;
    const glass = !!document.documentElement.dataset.glass;
    if (!glass) {
      if (snapH !== H + "px") { snapH = H + "px"; snap.style.height = snapH; }
      if (!snap.hidden) snap.hidden = true;
      return;
    }
    // All reads before any style write (#169: avoids forced layout on pull start).
    const cs = getComputedStyle(document.documentElement);
    const wallVar = cs.getPropertyValue("--wallpaper") || "";
    const glassBlur = parseFloat(cs.getPropertyValue("--glass-blur")) || 6;
    const bgCol = cs.getPropertyValue("--bg").trim();
    const m = /url\(["']?([^"')]+)["']?\)/.exec(wallVar);
    const wall = m && (wallCopyNow(m[1]) || wallImg(m[1]));
    const icons = [...document.querySelectorAll(".agrid .app-icon, #dock .app-icon, #agentbar.hero, .ag-row, .ag-run")];   // grid and dock; not the Library rows (a rect read each, #147)
    // Working size 1/6 of the screen (1/8 for a strong --glass-blur), output 1/2: frost() (boxblur.js) does
    // the shrinking, blurring and enlarging on pixels, so nothing depends on WebKitGTK's canvas smoothing.
    const div = glassBlur > 14 ? 8 : 6;
    const sw = Math.max(2, Math.round(W / div)), sh = Math.max(2, Math.round(H / div));
    // The icons' places first, in one layout pass, before any canvas work.
    let t1 = performance.now();
    const rects = icons.map((n) => n.getBoundingClientRect());
    SNAP_T.rects = performance.now() - t1;
    if (snapH !== H + "px") { snapH = H + "px"; snap.style.height = snapH; }
    if (snap.hidden) snap.hidden = false;
    // The same home under the sheet as last time (wallpaper, theme, size, every icon in the same place and loaded):
    // .sr-snap still holds that frost, so this pull's first frame skips it (22 ms on the phone, issue #1315).
    const sig = [m ? m[1] : "", !!(wall && wall.complete && wall.naturalWidth), W, H, div, bgCol, !!(m && wallSmall.key === m[1] + "|" + sw * 4 + "x" + sh * 4),
      rects.map((r, i) => { const n = icons[i], img = n.tagName === "IMG" ? n : n.querySelector(":scope > img");
        return Math.round(r.left) + "," + Math.round(r.top) + "," + Math.round(r.width) + (img && img.complete && img.naturalWidth ? "i" : ""); }).join(" ")].join("|");
    if (sig === snapSig) { SNAP_T.wall = 0; SNAP_T.cached = true; return; }
    snapSig = sig;
    frost((g, w, h) => {
      const s = w / W;
      g.fillStyle = bgCol || "#000";
      g.fillRect(0, 0, w, h);
      t1 = performance.now();
      const small = m && wallSmall.key === m[1] + "|" + w + "x" + h ? wallSmall.c : null;
      SNAP_T.cached = !!small;
      if (small) g.drawImage(small, 0, 0);
      else if (wall && wall.complete && wall.naturalWidth) {
        const k = Math.max(w / wall.naturalWidth, h / wall.naturalHeight), iw = wall.naturalWidth * k, ih = wall.naturalHeight * k;
        g.drawImage(wall, (w - iw) / 2, (h - ih) / 2, iw, ih);
      }
      if (m && !small) prepWall(m[1], w, h);
      SNAP_T.wall = performance.now() - t1;
      // What sits on the wallpaper: icons as pictures, cards and folders as soft light shapes.
      for (let i = 0; i < icons.length; i++) {
        const n = icons[i], r = rects[i];
        if (r.width < 4 || r.bottom < 0 || r.top > H || r.right < 0 || r.left > W) continue;
        const img = n.tagName === "IMG" ? n : n.querySelector(":scope > img");
        if (img && img.complete && img.naturalWidth) g.drawImage(img, r.left * s, r.top * s, r.width * s, r.height * s);
        else { g.fillStyle = "rgba(255,255,255,0.16)"; g.fillRect(r.left * s, r.top * s, r.width * s, r.height * s); }
      }
    }, sw, sh, Math.round(W / 2), Math.round(H / 2), 2, snap);
  }
  // The wallpaper at the frost's working size, made once per wallpaper and size, after an async decode and away
  // from any pull: drawing the full photo (1810x2412) into the small canvas inside the pull's first frame cost
  // most of an 84 ms frame (2026-11-01 audit). The first pull after a wallpaper change still draws it the old
  // way (and asks for this copy); later pulls draw the small copy. Watched: the root's inline --wallpaper.
  const wallSmall = { key: "", c: null, busy: "" };
  function prepWall(url, w, h) {
    const key = url + "|" + w + "x" + h;
    if (wallSmall.key === key || wallSmall.busy === key) return;
    wallSmall.busy = key;
    let i = null;
    wallCopy(url).then((c) => { i = c; return new Promise((r) => setTimeout(r, 50)); }).then(() => {
      if (wallSmall.busy !== key) return;
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      const g = c.getContext("2d");
      const k = Math.max(w / i.naturalWidth, h / i.naturalHeight), iw = i.naturalWidth * k, ih = i.naturalHeight * k;
      g.drawImage(i, (w - iw) / 2, (h - ih) / 2, iw, ih);
      wallSmall.key = key; wallSmall.c = c; wallSmall.busy = "";
      preSnapSoon();
    }).catch(() => { if (wallSmall.busy === key) wallSmall.busy = ""; });
  }
  // Pre-render .sr-snap while Home is idle (#169): drawing the first frost inside the pull's first frame cost
  // 39-100 ms on the phone (40-54 ms on Mac). Doing it once after load/wallpaper settle warms WebKit's canvas
  // readback AND populates snapSig, so the first pull hits cache (<1 ms).
  let preSnapT = 0;
  function preSnapSoon() {
    clearTimeout(preSnapT);
    preSnapT = setTimeout(() => {
      if (document.hidden || isOpen() || M.mode !== "idle" || !document.documentElement.dataset.glass) return;
      drawSnap();
    }, 120);
  }
  // Size of the frost's first canvas (frost() draws at 4x the working size), as drawSnap_ computes it.
  function prepNow() {
    if (!document.documentElement.dataset.glass) return;
    warmFrost();
    const m = /url\(["']?([^"')]+)["']?\)/.exec(document.documentElement.style.getPropertyValue("--wallpaper") || "");
    if (!m) { preSnapSoon(); return; }
    const W = vpW || window.innerWidth, H = vpH || window.innerHeight;
    const div = (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--glass-blur")) || 6) > 14 ? 8 : 6;
    const w4 = Math.max(2, Math.round(W / div)) * 4, h4 = Math.max(2, Math.round(H / div)) * 4;
    if (wallSmall.key === m[1] + "|" + w4 + "x" + h4) preSnapSoon();
    else prepWall(m[1], w4, h4);
  }
  // The first frost of a page load used to run inside the first pull's first frame: the page's first canvas readback
  // (getImageData; 140 ms the first time in the Mac harness, 2 ms after) and frost's loops still cold (pulls one to
  // three drew the snapshot in 55, 26 and 6 ms). Once per page load, away from any pull, pay both on a blank picture
  // of the same sizes (#169, 2026-11-15).
  let frostWarm = false;
  function warmFrost() {
    if (frostWarm) return;
    frostWarm = true;
    const W = vpW || window.innerWidth, H = vpH || window.innerHeight, sw = Math.max(2, Math.round(W / 6)), sh = Math.max(2, Math.round(H / 6));
    try { for (let i = 0; i < 2; i++) frost((g, w, h) => g.fillRect(0, 0, w, h), sw, sh, Math.round(W / 2), Math.round(H / 2), 2); } catch {}
  }
  let prepT = 0, lastWallVar = null;
  new MutationObserver(() => {
    const v = document.documentElement.style.getPropertyValue("--wallpaper");
    if (v === lastWallVar) return;
    lastWallVar = v;
    clearTimeout(prepT); prepT = setTimeout(prepNow, 450);
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["style", "data-glass"] });
  prepT = setTimeout(prepNow, 700);
  const wallImgs = new Map();
  function wallImg(url) {
    if (wallImgs.has(url)) return wallImgs.get(url);
    const i = new Image();
    i.src = url;
    wallImgs.set(url, i);
    return i;
  }

  // The empty part of the list is a dismiss zone: a tap closes search, a swipe up or down moves it with the
  // finger (p falls with the distance) and closes it past 60 px or on a flick, else it springs back. With
  // typed results that scroll, only a pull down from the top does.
  let dz = null;
  // A touch on the zone or the pane must not take focus from the field: the blur hid the keyboard at once (a
  // dismiss drag that springs back keeps it). close() sends the keyboard away itself.
  for (const z of [list, bg]) z.addEventListener("mousedown", (e) => { if (!e.target.closest("input, .sr-row, .sr-app, .sr-ans, .sr-turn, button")) e.preventDefault(); });
  list.addEventListener("pointerdown", (e) => {
    // A dismiss drag whose lift never came left the open pane faded part way in "drag" mode (2026-10-21): a new
    // first finger springs it back to open before anything else.
    if (dz && dz.moved && e.isPrimary && M.mode === "drag" && isOpen()) springTo(1, 0, "srOpen");
    if (e.target.closest(".sr-row, .sr-app, .sr-ans, .sr-sugg, .sr-turn") || M.target < 1) { dz = null; return; }
    dz = { id: e.pointerId, y0: e.clientY, dy: 0, moved: false, any: list.classList.contains("idle") || list.scrollHeight <= list.clientHeight + 1, top: list.scrollTop <= 0, hist: [] };
  });
  list.addEventListener("pointermove", (e) => {
    if (!dz || e.pointerId !== dz.id) return;
    const dy = e.clientY - dz.y0;
    if (!dz.moved) {
      if (Math.abs(dy) < 8) return;
      if (!dz.any && !(dz.top && dy > 0)) { dz = null; return; }     // a scroll of the results
      dz.moved = true;
      dz.y0 = e.clientY;              // from here: no jump by the slop
      M.mode = "drag";
      if (M.raf) { cancelAnimationFrame(M.raf); M.raf = 0; }
      try { list.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    }
    dz.dy = e.clientY - dz.y0;
    dz.hist.push([e.timeStamp, dz.dy]);
    while (dz.hist.length > 2 && e.timeStamp - dz.hist[0][0] > 80) dz.hist.shift();
    M.p = 1 - Math.abs(dz.dy) / (2 * PULL_DIST);
    M.sy = dz.dy * 0.4;
    M.inputAt = performance.now();
    guard();
    if (!M.raf) M.raf = requestAnimationFrame((now) => { M.raf = 0; paintM(); });
  });
  const dzEnd = (e, cancelled) => {
    if (!dz || e.pointerId !== dz.id) return;
    const z = dz;
    dz = null;
    // A tap: start the close on the next frame, after the tap's own work (a 20-40 ms frame when started here).
    if (!z.moved) { if (!cancelled) requestAnimationFrame(() => close()); return; }
    const a = z.hist[0], b = z.hist[z.hist.length - 1];
    const v = a && b && b[0] > a[0] ? (b[1] - a[1]) / (b[0] - a[0]) : 0;     // px per ms
    const go = !cancelled && (Math.abs(z.dy) > 60 || Math.abs(v) > 0.5);
    M.vy = v * 400;
    if (go) { haptic("tick"); close(-Math.abs(v) * 1000 / (2 * PULL_DIST)); }
    else springTo(1, 0, "srOpen");
  };
  list.addEventListener("pointerup", (e) => dzEnd(e, false));
  list.addEventListener("pointercancel", (e) => dzEnd(e, true));

  function open(v) {
    if (root.classList.contains("open")) return;
    input.value = "";
    files = []; filesQ = ""; notes = []; notesQ = ""; items = null;
    // Draw/check frost snapshot BEFORE freeze() mutates <html> style/classes (#169, matches pull()).
    if (!root.classList.contains("pull")) { drawSnap(); root.classList.add("pull"); }
    freeze(true);
    root.classList.add("open");
    root.setAttribute("aria-hidden", "false");
    haptic("tap");
    ask.onOpen();
    render(false);
    if (ask.hasConv()) ask.toEnd();
    springTo(1, v || 0, "srOpen");
    // The keyboard comes up with the pane (2026-10-21, issue #536). Focus and the keyboard request run after the
    // spring's first frame, in a task of their own (rAF, then a timeout), so the first frames carry no focus work.
    requestAnimationFrame(() => setTimeout(() => { if (isOpen() && M.target > 0 && document.activeElement !== input) kbUp(); }, 0));
    const t0 = performance.now();
    const p = loadThreads();
    if (p) p.then(() => { if (isOpen()) setTimeout(() => { if (isOpen() && !input.value && shownKey !== threadsKey) render(false); }, Math.max(0, 400 - (performance.now() - t0))); });
  }
  // The keyboard leaves as the close begins, as on iOS: it slides down while the pane fades (owner,
  // 2026-10-21: it used to stay up until the spring had settled, then left on its own and the grid popped in
  // under it). That costs no frame now: the home window keeps its full height while search is open
  // (osk-over, phone-shell.py fit_home), so the keyboard going resizes and relayouts nothing.
  function close(v) {
    if (!root.classList.contains("open")) return;
    clearTimeout(fileTimer);
    ask.onClose();
    root.classList.remove("open");
    root.setAttribute("aria-hidden", "true");
    // The fade starts first and the keyboard is sent away on the next frame: blurring and the host's
    // keyboard work in the same task held the first close frames 22 to 36 ms, so the keyboard was gone
    // before the pane moved (recorded 2026-10-21). The close spring is critically damped and a little
    // softer than the open one, so the pane fades over the keyboard's 200 ms slide; a tap starts it moving.
    springTo(0, typeof v === "number" ? v : -3, "srClose", SP_CLOSE);
    requestAnimationFrame(() => {
      if (isOpen()) return;              // opened again within the frame
      if (document.activeElement === input) input.blur();
      host({ op: "osk", show: false });
    });
  }
  const isOpen = () => root.classList.contains("open");
  // Focus the field (typing works at once) and ask the shell for the keyboard: a focus by script does not raise
  // phone-osk the way a tap does. The home window keeps its full height under it (osk-over, sent by freeze).
  function kbUp() {
    input.focus({ preventScroll: true });
    host({ op: "osk", show: true });
  }
  // The home screen keeps its height while search is open, so a keyboard that shrinks the window neither
  // relayouts the grid nor lifts the home pill over the keys. Let go once the window is full height again.
  // Since 2026-10-21 the shell keeps the window full height under the keyboard while search is open
  // (osk-over), so this only matters for a keyboard that was already up when search opened.
  const html = document.documentElement;
  let thawWait = 0, thawCheck = null;
  function freeze(on) {
    clearTimeout(thawWait);
    if (thawCheck) { window.removeEventListener("resize", thawCheck); thawCheck = null; }   // a reopen within 900 ms
    if (on) {
      kbOver(true);
      if (!html.classList.contains("sr-open")) { html.style.setProperty("--sr-h", (vpH || window.innerHeight) + "px"); html.classList.add("sr-open"); }
      return;
    }
    const full = parseFloat(html.style.getPropertyValue("--sr-h")) || 0;
    const thaw = () => { window.removeEventListener("resize", check); clearTimeout(thawWait); if (!isOpen() && M.mode === "idle") html.classList.remove("sr-open"); };
    const check = () => { if ((vpH || window.innerHeight) >= full - 2) thaw(); };
    thawCheck = check;
    window.addEventListener("resize", check);
    thawWait = setTimeout(thaw, 900);
    check();
  }
  // While search is open or being pulled the shell keeps the home window at full height under the keyboard
  // (it used to shrink it above the keys); off again once the close has settled, and once now in case the
  // page reloaded mid-search.
  let over = null, kbPx = 0;
  function kbOver(on) { if (on !== over) { over = on; host({ op: "osk-over", on }); } }
  kbOver(false);
  // The height the keyboard covers, css px. Applied at once while open or closed and still; a close in
  // flight keeps the old padding (no relayout of the list under the fading pane), rested() applies it.
  function setKb() {
    const v = kbPx > 0 ? kbPx + "px" : "";
    if (root.style.getPropertyValue("--sr-kb") !== v) { if (v) root.style.setProperty("--sr-kb", v); else root.style.removeProperty("--sr-kb"); }
  }
  window.addEventListener("phone-kb-inset", (e) => {
    const x = (e && e.detail) || {};
    kbPx = x.px > 0 ? Math.round(x.px * (x.w > 0 ? window.innerWidth / x.w : 1)) : 0;     // logical px to css px
    // While the open spring runs the padding waits for rested() (the keyboard now comes up mid-spring).
    if ((isOpen() && M.mode !== "spring") || M.mode === "idle") setKb();
  });
  // The finger on the home screen (app.js homePull): dy css px since the pull started, t the newest touch's time.
  // up: the finger goes up (Home's swipe up, owner 2026-11-08), so the view rises from below instead of coming down.
  function pull(dy, t, up) {
    if (isOpen() && M.mode !== "drag") return;
    if (M.mode !== "drag") {
      M.up = !!up;
      if (M.raf) { cancelAnimationFrame(M.raf); M.raf = 0; }
      // Draw/check frost snapshot BEFORE freeze() mutates <html> style/classes (#169).
      if (!root.classList.contains("pull")) { loadThreads(); drawSnap(); root.classList.add("pull"); }
      freeze(true);
      M.mode = "drag"; M.sy = 0; M.vy = 0;
      if (M.st) stDone();
      stStart("srDrag");
      live(true);
    }
    M.touchT = t || performance.now();
    M.inputAt = performance.now();
    guard();
    M.p = Math.max(0, Number.isFinite(dy) ? dy : 0) / PULL_DIST;
    stFrame(performance.now());
    paintM();
  }
  // Finger lifted: v in css px per ms (down > 0). Open from where it is, or go back, with that speed.
  function endPull(goOpen, v) {
    if (M.mode !== "drag") { if (goOpen) open(); return; }
    const pv = ((v || 0) * 1000) / PULL_DIST;
    if (goOpen) open(pv);
    else springTo(0, pv, "srClose");
  }
  // A pull that never got its end (the home view hid, or the touchend was lost): let it go back.
  function cancelPull() {
    if (M.mode === "drag" && !isOpen()) springTo(0, 0, "srClose");
    // Also a dismiss drag on the open pane (dz) cut off the same way (2026-10-21): back to fully open.
    else if (M.mode === "drag" && dz && dz.moved) { dz = null; springTo(1, 0, "srOpen"); }
  }
  // Open with text in the field, not sent: POST /api/navigate {view:"ask", text} (the Mods app's "Ask the assistant to
  // make one" starts the request, the owner finishes it). The caret goes to the end; the keyboard comes up as on open.
  function askWith(text) {
    open(0);
    const t = String(text || "");
    if (!t) return;
    input.value = t;
    input.dispatchEvent(new Event("input"));
    requestAnimationFrame(() => setTimeout(() => { try { input.setSelectionRange(t.length, t.length); } catch (e) { /* not focusable yet */ } }, 0));
  }
  // For the harness (tools/harness/run search-race) and debugging: the motion state.
  window.__sr = () => ({ mode: M.mode, p: Math.round(M.p * 1000) / 1000, target: M.target, raf: !!M.raf, guard: !!guardT, open: isOpen() });
  // The same in /api/ui-text motionHome.srNow, read at dump time (a phone test checks the pane came to rest).
  if (d.motion) Object.defineProperty(d.motion, "srNow", { enumerable: true, configurable: true, get: () => ({ ...window.__sr(), live: root.classList.contains("live") }) });
  return { open: () => open(0), ask: askWith, close: () => close(), isOpen, back: () => { if (!isOpen()) return false; close(); return true; }, pull, endPull, cancelPull };
}

// For tests (node): the pure parts.
export const _test = { score, calc, convert, answer, fuzzy };
// Settings > the search field at the top of the list (settings.js) ranks the same index the same way.
export { SETTINGS as SETTINGS_INDEX, score as searchScore, norm as searchNorm };
