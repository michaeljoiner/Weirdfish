// Appearance: theme, display scale, text size, accent.
//
// theme/themes/index.json is a list (or {themes: [...]}) of
//   { id, name, dark?, bg?, accent?, terminal?: {...} }
// terminal may be {background, foreground, regular0..7, bright0..7} (foot names),
// {bg, fg, palette|colors: [16 hex]}, or a bare array of 16 hex colors.

import fs from "node:fs";
import path from "node:path";
import { HOME, PHONE_DIR, STATE_DIR, settings, saveSettings, readJSON, run, broadcast, writeFileAtomic } from "./util.mjs";
import { applyMonitor } from "./system.mjs";
import * as journal from "./settingsjournal.mjs";
import { derive, wallKey } from "./dyntheme.mjs";
import { cornersOf, mergeCorners } from "./lockcorners.mjs";
import { tintOf, weightOf, widgetsOf, parseTint, parseWeight, parseWidgets } from "./lockstyle.mjs";

const THEME_DIR = path.join(PHONE_DIR, "theme");
const THEME_CSS = path.join(THEME_DIR, "theme.css");
const INDEX = path.join(THEME_DIR, "themes/index.json");
const FOOT_DIR = path.join(HOME, ".config/foot");
const GTK3_INI = path.join(HOME, ".config/gtk-3.0/settings.ini");
const GTK4_CSS = path.join(HOME, ".config/gtk-4.0/gtk.css");
// Display size (owner 2026-11-18: even steps, as Android's Display size): about 12% per step from Default. Every
// scale is a whole 1/120 step (Wayland's fractional-scale unit, so apps draw sharp) and gives a whole logical width
// (1080 / scale: 540, 450, 400, 360, 320). 2.7 and 3.375 leave a fractional logical height (893.3, 714.7), which
// Hyprland only takes with debug:disable_scale_checks (hypr/hyprland.lua); without it they snap to 3.0.
const SCALES = { small: "2.0", default: "2.4", large: "2.7", larger: "3.0", largest: "3.375" };
// Before 2026-11-18 the steps were small 2.0, default 2.4, large 3.0, larger 3.6. A settings file without displayV 2
// is moved once to the nearest new step (large 3.0 is now "larger", larger 3.6 is now "largest" 3.375).
const OLD_DISPLAY = { small: "small", default: "default", large: "larger", larger: "largest" };
const TEXTS = [0.9, 1, 1.15, 1.3, 1.5, 1.8, 2];     // #185: up to 200%, as Android's largest font size and iOS Larger Text
const BLOCK_RE = /\n?\/\* phone:scale \*\/[\s\S]*?\/\* \/phone:scale \*\/\n?/g;
const WALL_STOCK = path.join(THEME_DIR, "wallpapers");
const WALL_USER = path.join(STATE_DIR, "wallpapers");
const WALL_TYPES = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };
// Icon styles (docs/ICONS.md): color (shown as Original), tinted and dark (iOS), glass. Since 2026-11-18 the old Android
// "themed" style is tinted, "original" is accepted for color, and the tone always follows the theme (iconTone "auto");
// old values are still accepted so older agents and settings files keep working.
const ICON_STYLES = ["color", "tinted", "dark", "glass"];
const ICON_STYLE_ALIASES = { original: "color", themed: "tinted" };
const iconStyleOf = (v) => ICON_STYLE_ALIASES[v] || v;
const ICON_TONES = ["auto", "light", "dark"];
const ICON_SHAPES = ["squircle", "circle", "rounded"];
const ICON_SIZES = ["small", "default", "large"];
// Home widgets on Apps 1 (app.js ensureWeather): one wide card, two small ones (different types) or none.
// An app's own widget (#118, docs/DESIGN-SYSTEM.md section 7): {type:"app", app:"<id>", widget:"<widget id>", size}, from
// the app manifest's "widgets"; the shell draws the card and the app's page inside it (app.js appWidgetEl).
const WIDGET_TYPES = ["weather", "clock", "battery", "app"];
const appWidgetOk = (x) => typeof x.app === "string" && /^[a-z][a-z0-9-]{1,30}$/.test(x.app) && typeof x.widget === "string" && /^[\w-]{1,30}$/.test(x.widget) && Object.keys(x).length === 4;
const widgetKey = (x) => x.type === "app" ? "app:" + x.app + "/" + x.widget : x.type;
function widgetsOk(w) {
  if (!Array.isArray(w) || w.length > 2) return false;
  if (!w.every((x) => x && WIDGET_TYPES.includes(x.type) && (x.size === "wide" || x.size === "small") && (x.type === "app" ? appWidgetOk(x) : Object.keys(x).length === 2))) return false;
  if (w.length === 2 && (widgetKey(w[0]) === widgetKey(w[1]) || w.some((x) => x.size !== "small"))) return false;
  return true;
}      // home grid, dock and folder icons: 52, 60, 68 px (style.css, app.js measure)
const LIVE_LOOKS = ["water", "chrome", "matrix", "ink", "shards"];   // shell/ui/livewall.js LIVE_LOOKS (Event horizon, Oil slick, Tron grid removed 2026-11-18)
const DYN = "dynamic";                 // the "From wallpaper" pseudo theme (shell/dyntheme.mjs)
const DYN_MODES = ["auto", "dark", "light"];
const GLASS_DEFAULT = 40;
// Lock screen clock styles (shell/ui/clocks.js CLOCKS, issue #849); "stacked" is the default.
// Where the lock clock sits (ui/locklayouts.css, issue #849); "free" uses lockClockPos {x, y}, 0 to 1 of the screen.
const LOCK_LAYOUTS = ["compact", "center", "low", "left", "hero", "side", "status", "dynamic", "free"];   // depth retired 2026-11-07 (a stored "depth" reads as the default)
const posOk = (p) => p && typeof p === "object" && Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
const LOCK_CLOCKS = ["stacked", "classic", "thin", "bold", "split", "condensed", "serif", "geometric", "mono", "outline", "analog"];               // Liquid Glass level when the owner never set one (glass lane, logs/night/glass-1019.md)
let dynPreview = null;                 // last derived {bg, surface, text, accent, seeds, mode}
const hex6 = (v) => /^#?[0-9a-f]{6}$/i.test(String(v || ""));
const bare = (v) => String(v).replace(/^#/, "").toLowerCase();

function themes() {
  const j = readJSON(INDEX, []);
  const list = Array.isArray(j) ? j : j.themes || [];
  return list.filter((t) => t && typeof t.id === "string");
}

function current() {
  const a = settings.appearance || {};
  const t = themes().find((x) => x.id === a.theme);
  return {
    theme: a.theme ?? null,
    display: a.display ?? "default",
    text: a.text ?? 1,
    accent: a.accent ?? t?.accent ?? null,
    iconStyle: ICON_STYLES.includes(iconStyleOf(a.iconStyle)) ? iconStyleOf(a.iconStyle) : "color",
    showNames: a.showNames !== false,                       // app names under the icons on the home grid and folders
    iconTone: "auto",                                       // plates follow the theme (no Tone choice since 2026-11-18)
    iconShape: ICON_SHAPES.includes(a.iconShape) ? a.iconShape : "squircle",
    iconSize: ICON_SIZES.includes(a.iconSize) ? a.iconSize : "default",
    gridCols: a.gridCols === 5 ? 5 : 4,                     // Home Screen columns (opt-in 5; app.js keeps a separate 5-column layout)
    widgets: widgetsOk(a.widgets) ? a.widgets : [{ type: "weather", size: "wide" }],
    // A saved stock image that is gone (the 2026-11-18 wallpaper swap) or a removed live look reads as none, so the
    // page falls back to the theme background, or to the still image under a removed look.
    wallpaper: a.wallpaper && a.wallpaper.kind === "image" && !wallFile(a.wallpaper.file) ? null : a.wallpaper ?? null,
    dynamicMode: DYN_MODES.includes(a.dynamicMode) ? a.dynamicMode : "dark",
    // Reduce transparency (Settings > Accessibility, board #74) draws every page at glass 0, the theme as designed;
    // glassLevel keeps the owner's own level for when it is turned off again.
    glass: a.reduceTransparency === true ? 0 : Number.isInteger(a.glass) ? a.glass : GLASS_DEFAULT,
    glassLevel: Number.isInteger(a.glass) ? a.glass : GLASS_DEFAULT,
    reduceTransparency: a.reduceTransparency === true,
    contrast: a.contrast === true,          // Increase contrast (html[data-contrast], theme/theme.css, board #74)
    lockClock: LOCK_CLOCKS.includes(a.lockClock) ? a.lockClock : "stacked",   // lock screen and always-on clock style
    lockLayout: LOCK_LAYOUTS.includes(a.lockLayout) ? a.lockLayout : "compact",   // the default since 2026-11-07 (owner, gallery 4)
    lockClockPos: posOk(a.lockClockPos) ? { x: a.lockClockPos.x, y: a.lockClockPos.y } : null,
    lockCorners: cornersOf(a.lockCorners),   // the lock's corner shortcuts {left, right}, empty until added (board #42, lockcorners.mjs)
    lockTint: tintOf(a.lockTint),           // the clock's tint: null (white, fitted), "wall" or #rrggbb (board #43, lockstyle.mjs)
    lockWeight: weightOf(a.lockWeight),     // the clock's weight 100..900, null for the style's own (board #43)
    lockWidgets: widgetsOf(a.lockWidgets),  // the widget row under the lock clock, in order (board #43)
    livewall: a.livewall && LIVE_LOOKS.includes(a.livewall.look) ? a.livewall : null,   // live wallpaper {look, always} (shell/ui/livewall.js)
    reduceMotion: typeof a.reduceMotion === "boolean" ? a.reduceMotion : undefined,   // unset until the page or an agent sets it (issue #201)
    boldText: a.boldText === true,         // Settings > Appearance > Text and display size > Bold text (html[data-bold], board #55)
    clock24: a.clock24 === true,           // Settings > General > Date & time > 24-hour time (html[data-clock24], #150)
    speakScreen: a.speakScreen === true,   // Settings > Accessibility > Speak Screen: a two-finger pull from the top reads the screen (#193, overlay.js)
    screenReader: a.screenReader === true, // Settings > Accessibility > Screen reader: explore by touch, double-tap to activate (#200, shell/ui/reader.js)
    dynamic: dynPreview,
  };
}

// ---- wallpapers -------------------------------------------------------------
// Stock images live in theme/wallpapers/ (index.json: [{file, name, mode}]), the owner's own
// in ~/.local/share/phone/wallpapers/. Both may be missing or empty.
const wallFile = (name) => {
  const f = path.basename(String(name || ""));
  if (f !== name || !WALL_TYPES[path.extname(f).toLowerCase()]) return null;
  for (const dir of [WALL_USER, WALL_STOCK]) {
    const full = path.join(dir, f);
    try { if (fs.statSync(full).isFile()) return full; } catch { /* next */ }
  }
  return null;
};

export function wallpapers() {
  const j = readJSON(path.join(WALL_STOCK, "index.json"), []);
  const stock = (Array.isArray(j) ? j : j.wallpapers || []).filter((w) => w && typeof w.file === "string");
  const items = [];
  const seen = new Set();
  const add = (w, user) => {
    if (seen.has(w.file) || !wallFile(w.file)) return;
    seen.add(w.file);
    const thumb = path.join(WALL_STOCK, "thumbs", w.file);
    const hasThumb = !user && fs.existsSync(thumb);
    items.push({
      file: w.file, name: w.name || w.file.replace(/\.\w+$/, "").replace(/[-_]+/g, " "),
      mode: w.mode === "light" ? "light" : "dark", user: !!user,
      url: `/api/wallpaper?file=${encodeURIComponent(w.file)}`,
      thumb: hasThumb ? `/theme/wallpapers/thumbs/${encodeURIComponent(w.file)}` : `/api/wallpaper?file=${encodeURIComponent(w.file)}`,
    });
  };
  let own = [];
  try { own = fs.readdirSync(WALL_USER).sort(); } catch { /* none */ }
  for (const f of own) add({ file: f }, true);
  for (const w of stock) add(w, false);
  return items;
}

// GET /api/wallpaper?file=NAME: the image bytes (a day of caching plus an ETag).
// &subject=1: the wallpaper's subject cut out on transparency (subjects/NAME.png next to it, made on the Mac for
// now: there is no on-device segmentation until the NPU work, issue #474); the depth layout draws it over the clock.
export function serveWallpaper(req, res, url) {
  let full = wallFile(url.searchParams.get("file"));
  if (full && url.searchParams.get("subject") === "1") full = path.join(path.dirname(full), "subjects", path.basename(full).replace(/\.\w+$/, "") + ".png");
  if (!full) { res.writeHead(404); return res.end("no such wallpaper"); }
  fs.stat(full, (err, st) => {
    if (err) { res.writeHead(404); return res.end(); }
    const etag = `"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`;
    const head = { "Content-Type": WALL_TYPES[path.extname(full).toLowerCase()] || "image/png", "Cache-Control": "public, max-age=86400", ETag: etag };
    if (req.headers["if-none-match"] === etag) { res.writeHead(304, head); return res.end(); }
    fs.readFile(full, (e, data) => {
      if (e) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { ...head, "Content-Length": data.length });
      res.end(data);
    });
  });
}

// Normalise a wallpaper request: null clears it; an object without `kind` adjusts the
// current image wallpaper (so a slider can send just {dim}).
function parseWallpaper(w, cur) {
  if (w === null) return { ok: true, value: null };
  if (typeof w !== "object" || Array.isArray(w)) return { ok: false, error: "bad wallpaper" };
  const base = w.kind ? {} : (cur && cur.kind === "image" ? cur : null);
  if (!w.kind && !base) return { ok: false, error: "bad wallpaper" };
  const m = { ...(base || {}), ...w };
  if (m.kind === "color") {
    if (!hex6(m.value)) return { ok: false, error: "bad wallpaper color" };
    return { ok: true, value: { kind: "color", value: "#" + bare(m.value) } };
  }
  if (m.kind === "image") {
    if (!wallFile(m.file)) return { ok: false, error: "unknown wallpaper file" };
    const dim = Math.min(0.6, Math.max(0, Number(m.dim) || 0));
    return { ok: true, value: { kind: "image", file: m.file, dim: Math.round(dim * 100) / 100, blur: m.blur === true } };
  }
  return { ok: false, error: "bad wallpaper kind" };
}

// Increase contrast and Bold text for every page that loads theme.css (the apps through app-kit.js, board #74). They
// ride in the marked block: applyTheme copies themes/<id>.css over theme.css and none of the themes carries them, so
// they were gone after the first theme change (#146). html[data-contrast] wins over the theme's :root values.
const A11Y_CSS = `html[data-contrast="1"] {
  --text-dim: color-mix(in srgb, var(--text) 84%, var(--bg));
  --text-dim-2: color-mix(in srgb, var(--text) 88%, var(--bg));
  --text-dim-3: color-mix(in srgb, var(--text) 76%, var(--bg));
  --text-dim-4: color-mix(in srgb, var(--text) 78%, var(--bg));
  --text-dim-5: color-mix(in srgb, var(--text) 82%, var(--bg));
  --border: color-mix(in srgb, var(--text) 34%, var(--bg));
  --border-2: color-mix(in srgb, var(--text) 42%, var(--bg));
}
html[data-bold="1"] body { -webkit-text-stroke: 0.035em currentColor; }`;

// Rewrite the marked block at the end of theme.css (a no-op if theme.css is missing).
function writeScaleBlock() {
  const a = settings.appearance || {};
  let css = "";
  try { css = fs.readFileSync(THEME_CSS, "utf8"); } catch { return false; }
  const old = css;
  css = css.replace(BLOCK_RE, "\n").trimEnd();
  const vars = `--ui-scale:1;--text-scale:${a.text ?? 1}` + (a.accent ? `;--accent:${a.accent}` : "");
  const out = `${css}\n\n/* phone:scale */ :root{${vars}}\n${A11Y_CSS} /* /phone:scale */\n`;
  // Unchanged: no write. Every write makes the pages swap theme.css (a full style pass and a grid layout, 70-78 ms on
  // the phone), which every appearance change paid even when only the widgets or the icon size changed (2026-11-01).
  if (out !== old) writeFileAtomic(THEME_CSS, out);   // a reset mid-write left an unstyled home (#132)
  return true;
}

// Terminal palette as foot color lines (hex without '#'). foot 1.28 reads
// [colors-dark] (the default theme); the old [colors] section is an error.
function footColors(t) {
  const term = t.terminal || t.foot;
  if (!term) return null;
  const arr = Array.isArray(term) ? term : term.palette || term.colors;
  const get = (k, i) => term[k] ?? (Array.isArray(arr) ? arr[i] : undefined);
  const lines = ["[colors-dark]"];
  const fg = (!Array.isArray(term) && (term.foreground ?? term.fg)) || t.text || t.fg;
  const bg = (!Array.isArray(term) && (term.background ?? term.bg)) || t.bg;
  if (fg) lines.push(`foreground=${bare(fg)}`);
  if (bg) lines.push(`background=${bare(bg)}`);
  for (let i = 0; i < 16; i++) {
    const v = get(`${i < 8 ? "regular" : "bright"}${i % 8}`, i);
    if (hex6(v)) lines.push(`${i < 8 ? "regular" : "bright"}${i % 8}=${bare(v)}`);
  }
  return lines.join("\n") + "\n";
}

const footFont = (size) => `font=GeistMono Nerd Font:size=${size},JetBrainsMono Nerd Font:size=${size}\n`;

// foot pt per Text size step (owner 2026-11-20, #260: 9 was too small to read; 11 x the default Text size 1.3 = 14.3).
const FOOT_PT = 11;
// Touch settings (padding, scroll speed, long press) ship in the image; foot reads only the user's foot.ini, so it includes them.
const FOOT_PHONE_INI = "/etc/xdg/foot/phone.ini";

function footIni(text) {
  const size = +(FOOT_PT * text).toFixed(1);
  const f = path.join(FOOT_DIR, "foot.ini");
  fs.mkdirSync(FOOT_DIR, { recursive: true });
  let ini = "";
  try { ini = fs.readFileSync(f, "utf8"); } catch { ini = footFont(size); }
  // An untouched old default (JetBrainsMono only) moves to GeistMono with JetBrainsMono as fallback.
  ini = ini.replace(/^font=JetBrainsMono Nerd Font:size=[\d.]+\s*$/m, footFont(size).trim());
  if (/^font=.*:size=[\d.]+/m.test(ini)) ini = ini.replace(/^font=.*$/m, (l) => l.replace(/:size=[\d.]+/g, `:size=${size}`));
  else if (!/^font=/m.test(ini)) ini = footFont(size) + ini;
  // include must sit in the main section, so put it first.
  if (!/^include=.*colors\.ini/m.test(ini)) ini = `include=~/.config/foot/colors.ini\n` + ini;
  if (fs.existsSync(FOOT_PHONE_INI) && !ini.includes(`include=${FOOT_PHONE_INI}`)) ini = `include=${FOOT_PHONE_INI}\n` + ini;
  writeFileAtomic(f, ini);
}

// Once at server start, so a new foot size or the touch include reaches a foot.ini written by an older server
// without waiting for the next theme or Text size change. Idempotent: writes only when the text differs.
try {
  const f = path.join(FOOT_DIR, "foot.ini");
  const before = fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null;
  if (before !== null) {
    footIni(settings.appearance?.text ?? 1);
  }
} catch (e) { console.error(`foot: ${e.message}`); }

// GTK3 ignores the color-scheme key that GTK4 and libadwaita follow, so GTK3 apps (Firefox, squeekboard, the
// odd tool) drew light Adwaita under a dark theme (issue #512, 2026-10-21). settings.ini carries the same
// light or dark choice for them; other keys in the file are kept. GTK3 reads it at start, so open apps
// change at their next launch.
function gtk3Ini(dark) {
  const line = `gtk-application-prefer-dark-theme=${dark ? 1 : 0}`;
  let ini = "";
  try { ini = fs.readFileSync(GTK3_INI, "utf8"); } catch {}
  if (/^gtk-application-prefer-dark-theme\s*=.*$/m.test(ini)) ini = ini.replace(/^gtk-application-prefer-dark-theme\s*=.*$/m, line);
  else if (/^\[Settings\]\s*$/m.test(ini)) ini = ini.replace(/^\[Settings\]\s*$/m, `[Settings]\n${line}`);
  else ini = `[Settings]\n${line}\n${ini ? "\n" + ini : ""}`;
  fs.mkdirSync(path.dirname(GTK3_INI), { recursive: true });
  writeFileAtomic(GTK3_INI, ini.endsWith("\n") ? ini : ini + "\n");
}

// GTK4 and libadwaita apps (GNOME Software, Image Viewer, Document Viewer ...) take the phone theme's colours, so a
// header bar matches the status bar above it and the app matches the built-in ones (docs/APP-DESIGN.md, section 9).
// libadwaita 1.6+ reads these CSS variables from the user's gtk.css at start; text outside the marked block is kept.
// Also drops the desktop close button (apps close from the switcher and the home gesture).
const GTK4_BEGIN = "/* phone theme: begin (generated by shell/appearance.mjs) */";
const GTK4_END = "/* phone theme: end */";
function gtk4Css() {
  const vars = {};
  let css = "";
  try { css = fs.readFileSync(THEME_CSS, "utf8"); } catch { return; }
  for (const m of css.matchAll(/(--[\w-]+)\s*:\s*([^;}]+)/g)) vars[m[1]] = m[2].trim();
  const accent = settings.appearance?.accent || vars["--accent"];
  const v = (k, d) => (hex6(vars[k]) ? vars[k] : d);
  const bg = v("--bg", "#0a0a0b"), surface = v("--surface", bg), raised = v("--surface-2", surface);
  const text = v("--text", "#ededea"), border = v("--border", raised);
  const acc = hex6(accent) ? accent : text, accText = v("--accent-text", bg);
  const block = [GTK4_BEGIN, ":root {",
    `  --window-bg-color: ${bg}; --window-fg-color: ${text};`,
    `  --view-bg-color: ${bg}; --view-fg-color: ${text};`,
    `  --headerbar-bg-color: ${bg}; --headerbar-fg-color: ${text}; --headerbar-backdrop-color: ${bg};`,
    `  --headerbar-border-color: ${text}; --headerbar-shade-color: ${border};`,
    `  --sidebar-bg-color: ${surface}; --sidebar-fg-color: ${text}; --sidebar-backdrop-color: ${surface};`,
    `  --secondary-sidebar-bg-color: ${surface}; --secondary-sidebar-fg-color: ${text};`,
    `  --card-bg-color: ${raised}; --card-fg-color: ${text};`,
    `  --dialog-bg-color: ${surface}; --dialog-fg-color: ${text};`,
    `  --popover-bg-color: ${surface}; --popover-fg-color: ${text};`,
    `  --thumbnail-bg-color: ${raised}; --thumbnail-fg-color: ${text};`,
    `  --accent-bg-color: ${acc}; --accent-fg-color: ${accText}; --accent-color: ${acc};`,
    "}", GTK4_END].join("\n");
  let file = "";
  try { file = fs.readFileSync(GTK4_CSS, "utf8"); } catch {}
  const i = file.indexOf(GTK4_BEGIN), j = file.indexOf(GTK4_END);
  file = i >= 0 && j > i ? file.slice(0, i) + block + file.slice(j + GTK4_END.length) : `${block}\n${file}`;
  fs.mkdirSync(path.dirname(GTK4_CSS), { recursive: true });
  writeFileAtomic(GTK4_CSS, file.endsWith("\n") ? file : file + "\n");
  run("gsettings", ["set", "org.gnome.desktop.wm.preferences", "button-layout", ""]);   // fire and forget
}

// "From wallpaper": a dark or light base theme plus a generated variable block (one decode per
// wallpaper, cached). Without a wallpaper it is plain Graphite.
const dynSource = (a) => `${wallKey(a.wallpaper ?? null)}|${a.dynamicMode || "dark"}`;
async function dynBase() {
  const a = (settings.appearance ||= {});
  const d = await derive(a.wallpaper, a.dynamicMode || "dark");
  dynPreview = d ? { ...d.preview, mode: d.mode } : null;
  return d;
}

async function applyTheme(id) {
  if (!/^[\w-]+$/.test(String(id))) return { ok: false, error: "bad theme id" };
  const a = (settings.appearance ||= {});
  let dyn = null, baseId = id;
  if (id === DYN) { dyn = await dynBase(); baseId = dyn && dyn.mode === "light" ? "paper" : "graphite"; }
  const src = path.join(THEME_DIR, "themes", `${baseId}.css`);
  if (!fs.existsSync(src)) return { ok: false, error: "unknown theme" };
  let css = fs.readFileSync(src, "utf8");
  if (dyn) css = `${css.trimEnd()}\n\n${dyn.css}\n`;
  writeFileAtomic(THEME_CSS, css);
  a.theme = id;
  a.dynSource = id === DYN ? dynSource(a) : undefined;
  let t = themes().find((x) => x.id === baseId) || {};
  if (dyn) {
    const v = dyn.vars;
    t = { ...t, bg: v["--bg"], text: v["--text"], mode: dyn.mode, terminal: { ...(t.terminal || {}), background: v["--bg"], foreground: v["--text"] } };
  }
  writeScaleBlock();
  const colors = footColors(t);
  try {
    if (colors) { fs.mkdirSync(FOOT_DIR, { recursive: true }); writeFileAtomic(path.join(FOOT_DIR, "colors.ini"), colors); }
    footIni(a.text ?? 1);
  } catch (e) { console.error(`foot: ${e.message}`); }
  const bg = t.bg ?? t.background ?? (!Array.isArray(t.terminal) && (t.terminal?.background ?? t.terminal?.bg));
  // Hyprland 0.56 with a Lua config: `hyprctl keyword` is gone, use eval.
  if (hex6(bg)) await run("hyprctl", ["eval", `hl.config({ misc = { background_color = 0x${bare(bg)} } })`]);
  const dark = t.dark ?? (t.mode ? t.mode === "dark" : true);
  run("gsettings", ["set", "org.gnome.desktop.interface", "color-scheme", dark ? "prefer-dark" : "default"]);   // fire and forget
  try { gtk3Ini(dark); } catch (e) { console.error(`gtk3 settings.ini: ${e.message}`); }
  try { gtk4Css(); } catch (e) { console.error(`gtk4 gtk.css: ${e.message}`); }
  return { ok: true };
}

// Android apps follow Display size and Text size (bin/phone-waydroid fit: density 160 x scale, font_scale = text). Fire and
// forget; it returns at once while Android is not running.
function waydroidFit(text) {
  run(path.join(PHONE_DIR, "bin/phone-waydroid"), ["fit", String(text)], { timeout: 30000 });
}

export async function setAppearance(body) {
  const a = (settings.appearance ||= {});
  const errors = [];
  if (body.theme != null) {
    // A new theme brings its own accent unless one is sent along.
    if (body.accent == null) delete a.accent;
    const r = await applyTheme(body.theme);
    if (!r.ok) errors.push(r.error);
  }
  if (body.display != null) {
    if (!SCALES[body.display]) errors.push("bad display size");
    else { a.display = body.display; a.displayV = 2; await applyMonitor({ scale: SCALES[body.display] }); waydroidFit(a.text ?? 1); }
  }
  if (body.text != null) {
    const v = Number(body.text);
    if (!TEXTS.includes(v)) errors.push("bad text size");
    else {
      a.text = v;
      await run("gsettings", ["set", "org.gnome.desktop.interface", "text-scaling-factor", String(v)]);
      try { footIni(v); } catch (e) { console.error(`foot: ${e.message}`); }
      waydroidFit(v);
    }
  }
  if (body.accent != null) {
    if (!hex6(body.accent)) errors.push("bad accent");
    else {
      a.accent = "#" + bare(body.accent);
      try { gtk4Css(); } catch (e) { console.error(`gtk4 gtk.css: ${e.message}`); }
    }
  }
  if (body.iconStyle != null) {
    if (!ICON_STYLES.includes(iconStyleOf(body.iconStyle))) errors.push("bad icon style");
    else a.iconStyle = iconStyleOf(body.iconStyle);
  }
  if (body.showNames != null) a.showNames = body.showNames === true || body.showNames === "1" || body.showNames === 1;
  if (body.iconTone != null) {
    if (!ICON_TONES.includes(body.iconTone)) errors.push("bad icon tone");
    else a.iconTone = "auto";        // accepted for old callers; the tone follows the theme
  }
  if (body.iconShape != null) {
    if (!ICON_SHAPES.includes(body.iconShape)) errors.push("bad icon shape");
    else a.iconShape = body.iconShape;
  }
  if (body.iconSize != null) {
    if (!ICON_SIZES.includes(body.iconSize)) errors.push("bad icon size");
    else a.iconSize = body.iconSize;
  }
  if (body.gridCols != null) {
    if (body.gridCols !== 4 && body.gridCols !== 5) errors.push("bad grid columns");
    else a.gridCols = body.gridCols;
  }
  if (body.widgets != null) {
    if (!widgetsOk(body.widgets)) errors.push("bad widgets");
    // an app's widget keeps its app and widget ids (#118: they were dropped here, so the saved entry failed widgetsOk
    // on the next read and the home page fell back to the weather widget)
    else a.widgets = body.widgets.map((x) => x.type === "app" ? { type: "app", app: x.app, widget: x.widget, size: x.size } : { type: x.type, size: x.size });
  }
  if (body.reduceMotion != null) a.reduceMotion = body.reduceMotion === true || body.reduceMotion === "1" || body.reduceMotion === 1;
  if (body.boldText != null) a.boldText = body.boldText === true || body.boldText === "1" || body.boldText === 1;
  if (body.clock24 != null) a.clock24 = body.clock24 === true || body.clock24 === "1" || body.clock24 === 1;
  if (body.speakScreen != null) a.speakScreen = body.speakScreen === true || body.speakScreen === "1" || body.speakScreen === 1;
  if (body.screenReader != null) a.screenReader = body.screenReader === true || body.screenReader === "1" || body.screenReader === 1;
  if (body.contrast != null) a.contrast = body.contrast === true || body.contrast === "1" || body.contrast === 1;
  if (body.reduceTransparency != null) a.reduceTransparency = body.reduceTransparency === true || body.reduceTransparency === "1" || body.reduceTransparency === 1;
  if (body.lockClock != null) {
    if (!LOCK_CLOCKS.includes(body.lockClock)) errors.push("lockClock is one of " + LOCK_CLOCKS.join(", "));
    else a.lockClock = body.lockClock;
  }
  if (body.lockLayout != null) {
    if (!LOCK_LAYOUTS.includes(body.lockLayout)) errors.push("lockLayout is one of " + LOCK_LAYOUTS.join(", "));
    else a.lockLayout = body.lockLayout;
  }
  if (body.lockCorners != null) {
    const r = mergeCorners(a.lockCorners, body.lockCorners);
    if (r.error) errors.push(r.error);
    else a.lockCorners = r.value;
  }
  // The lock screen editor (board #43, lockstyle.mjs): null or "auto" puts the tint and the weight back to the style's own.
  for (const [k, parse] of [["lockTint", parseTint], ["lockWeight", parseWeight], ["lockWidgets", parseWidgets]]) {
    if (body[k] === undefined) continue;
    const r = parse(body[k]);
    if (r.error) errors.push(r.error);
    else if (r.value === null) delete a[k];
    else a[k] = r.value;
  }
  if (body.lockClockPos != null) {
    const p = body.lockClockPos;
    if (!posOk(p)) errors.push("lockClockPos is {x, y}, each 0 to 1");
    else a.lockClockPos = { x: Math.round(p.x * 1000) / 1000, y: Math.round(p.y * 1000) / 1000 };
  }
  if (body.glass != null) {
    const v = Number(body.glass);
    if (!Number.isFinite(v) || v < 0 || v > 100) errors.push("bad glass level");
    else a.glass = Math.round(v);
  }
  // Live wallpaper (shell/ui/livewall.js): null or {look, always, log}; a still image or colour wallpaper
  // stays saved underneath and comes back when the look is turned off.
  if (body.livewall !== undefined) {
    const w = body.livewall;
    if (w === null || (w && w.look === "off")) delete a.livewall;
    else if (!w || typeof w !== "object" || !LIVE_LOOKS.includes(w.look)) errors.push("bad live wallpaper");
    else a.livewall = { look: w.look, always: w.always === true, ...(w.log === true ? { log: true } : {}) };
  }
  if (body.wallpaper !== undefined) {
    const r = parseWallpaper(body.wallpaper, a.wallpaper);
    if (!r.ok) errors.push(r.error);
    else if (r.value) a.wallpaper = r.value;
    else delete a.wallpaper;
  }
  // The dynamic theme follows the wallpaper: re-derive when it, or the light/dark choice, changed.
  if (body.dynamicMode != null) {
    if (!DYN_MODES.includes(body.dynamicMode)) errors.push("bad dynamic mode");
    else a.dynamicMode = body.dynamicMode;
  }
  if (a.theme === DYN && a.dynSource !== dynSource(a)) {
    if (body.accent == null) delete a.accent;     // a new wallpaper brings its own accent
    const r = await applyTheme(DYN);
    if (!r.ok) errors.push(r.error);
  } else if (!dynPreview) await dynBase().catch(() => {});
  saveSettings();
  writeScaleBlock();
  // The home page applies icon style, shape and wallpaper live from this event.
  broadcast({ type: "appearance", ...current() });
  return errors.length ? { ok: false, error: errors.join(", "), ...current() } : { ok: true, ...current() };
}

// GET: the themes plus the "From wallpaper" card first. Also re-derives when the dynamic theme is on
// and the wallpaper file changed behind our back (the owner's agent replaced it, or edited settings).
async function getAppearance() {
  const a = (settings.appearance ||= {});
  try {
    if (a.theme === DYN && a.dynSource !== dynSource(a)) {
      await applyTheme(DYN); saveSettings(); writeScaleBlock();
    } else await dynBase();
  } catch (e) { console.error(`dynamic theme: ${e.message}`); }
  const d = dynPreview;
  const g = themes().find((x) => x.id === "graphite") || {};
  const card = { id: DYN, name: "From wallpaper", dynamic: true, mode: d ? d.mode : "dark",
    accent: d ? d.accent : g.accent, bg: d ? d.bg : g.bg, surface: d ? d.surface : g.surface, text: d ? d.text : g.text,
    seeds: d ? d.seeds : [], empty: !d };
  return { ...current(), themes: [card, ...themes()] };
}

// One-time move of the old Display size names (see OLD_DISPLAY), then the panel follows the saved step.
function migrateDisplay() {
  const a = settings.appearance;
  if (!a || a.displayV === 2) return;
  if (a.display != null) a.display = OLD_DISPLAY[a.display] || (SCALES[a.display] ? a.display : "default");
  a.displayV = 2;
  saveSettings();
  const want = SCALES[a.display || "default"];
  if (settings.displayScale != null && String(settings.displayScale) !== want)
    setTimeout(() => applyMonitor({ scale: want }).catch((e) => console.error(`display size: ${e.message}`)), 3000);
}
migrateDisplay();

// A fresh image has no theme.css: it holds the owner's choice, so git ignores it and an image built from the repository
// ships none. Every page then had no colours at all (no --bg: the first-boot setup drew over the home screen, #323).
// Start it from the saved theme, else Graphite, the theme a development phone starts with.
if (!fs.existsSync(THEME_CSS)) {
  const want = settings.appearance?.theme || "graphite";
  applyTheme(want)
    .then((r) => (r && r.ok === false && want !== "graphite" ? applyTheme("graphite") : r))
    .then(() => saveSettings())
    .catch((e) => console.error(`theme.css: ${e.message}`));
}

// Returns a JSON-able value, or undefined when the route is not ours.
// GTK apps get the current theme from the first server start on (it was only written on a theme change before).
setTimeout(() => { try { gtk4Css(); } catch (e) { console.error(`gtk4 gtk.css: ${e.message}`); } }, 0);

export async function handle(p, method, body) {
  if (p === "/api/appearance") {
    if (method === "POST") return setAppearance(body);
    return getAppearance();
  }
  if (p === "/api/wallpapers") return { items: wallpapers() };
  // The Settings accent swatches post here.
  if (p === "/api/theme" && method === "POST") return setAppearance({ accent: body.accent });
  return undefined;
}

// Undo of an agent turn (board #61, settingsjournal.mjs): the fields it changed go back through setAppearance, so
// theme.css, GTK and the home page follow at once.
journal.onRestore("appearance", async (changes) => {
  const was = {};
  for (const c of changes) if (c.field) was[c.field] = c.before;
  const body = {};
  for (const [k, v] of Object.entries(was)) body[k] = v === undefined ? null : v;
  // An accent the theme brought (none of its own before): the theme puts it back.
  if ("accent" in was && was.accent === undefined) { delete body.accent; body.theme ??= settings.appearance?.theme; }
  if (body.theme == null) delete body.theme;
  if (Object.keys(body).length) await setAppearance(body);
  // fields setAppearance cannot clear (one that was not there before): written as they were, then theme.css again
  const a = (settings.appearance ||= {});
  let fix = false;
  for (const [k, v] of Object.entries(was)) {
    if (JSON.stringify(a[k]) === JSON.stringify(v)) continue;
    if (v === undefined) delete a[k]; else a[k] = v;
    fix = true;
  }
  if (fix) { saveSettings(); writeScaleBlock(); broadcast({ type: "appearance", ...current() }); }
});
