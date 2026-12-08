// Liquid Glass (glass.css): turns the Settings > Appearance > Glass level (0 to 100, /api/appearance
// "glass") into variables on <html>. Used by the home page (customize.js) and the overlay (overlay.js).
// 0 removes everything: no data-glass attribute, so no glass rule applies and no backdrop-filter exists.
// Work happens once per level or theme change (a few style writes); nothing runs while the page is still.

const root = document.documentElement;
// Blur radius at the top of the slider, in CSS px (glass lane measurements, logs/night/glass-1019.md).
export const BLUR_CAP = 12;
export const GLASS_DEFAULT = 40;
const VARS = ["--glass-k", "--glass-blur", "--glass-sat", "--glass-fill", "--glass-fill-w", "--glass-fill-card", "--glass-page",
  "--glass-sheen", "--glass-spec", "--glass-spec-low", "--glass-edge", "--glass-rim", "--glass-drop", "--glass-press", "--glass-halo",
  "--glass-tray", "--glass-scrim", "--glass-banner"];
let level = 0;

// Relative luminance of the theme's --bg (hex or rgb()); light themes get a brighter rim and keep more fill.
function bgLight() {
  const v = getComputedStyle(root).getPropertyValue("--bg").trim();
  let r, g, b, m;
  if ((m = v.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i))) {
    const h = m[1].length === 3 ? m[1].replace(/./g, "$&$&") : m[1];
    [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  } else if ((m = v.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i))) [r, g, b] = [m[1], m[2], m[3]].map(Number);
  else return false;
  const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b) > 0.35;
}

const pct = (x) => Math.round(x * 10) / 10 + "%";
const a = (x) => (Math.round(x * 1000) / 1000).toString();

function paint() {
  if (!level) {
    delete root.dataset.glass;
    for (const v of VARS) root.style.removeProperty(v);
    return;
  }
  const k = level / 100, light = bgLight();
  const set = (n, v) => root.style.setProperty(n, v);
  set("--glass-k", a(k));
  // Blur and clarity rise together; the blur reaches its cap at 80 and stays there.
  set("--glass-blur", Math.round(BLUR_CAP * Math.min(1, k / 0.8) * 10) / 10 + "px");
  set("--glass-sat", pct(100 + 70 * k));
  // How much of the theme colour stays in the pane (the rest is the blurred picture behind it).
  set("--glass-fill", pct(100 - (light ? 36 : 48) * k));       // panes over the theme's own background
  set("--glass-fill-w", pct(100 - (light ? 12 : 24) * k));     // panes harmony.js already made see-through
  set("--glass-fill-card", pct(100 - (light ? 30 : 40) * k));  // Settings cards on the frosted page
  set("--glass-page", pct(100 - (light ? 22 : 30) * k));       // full screen pages over the pre-blurred wallpaper
  set("--glass-tray", pct(97 - (light ? 12 : 16) * k));        // overlay trays: nothing behind them is blurred, so stay mostly opaque
  set("--glass-scrim", pct(97 - (light ? 18 : 24) * k));
  set("--glass-banner", pct(98 - (light ? 10 : 14) * k));     // banners and the HUD float over apps: stay readable
  // Rim and light: brighter on light themes, where a white edge needs more to show.
  set("--glass-sheen", a((light ? 0.22 : 0.05) + (light ? 0.2 : 0.09) * k));
  set("--glass-spec", a((light ? 0.55 : 0.1) + (light ? 0.35 : 0.3) * k));
  set("--glass-spec-low", a((light ? 0.2 : 0.03) + 0.06 * k));
  set("--glass-edge", a((light ? 0.12 : 0.03) + (light ? 0.14 : 0.07) * k));
  set("--glass-rim", a((light ? 0.4 : 0.06) + (light ? 0.35 : 0.2) * k));
  set("--glass-drop", a((light ? 0.08 : 0.18) + 0.12 * k));
  set("--glass-press", a(light ? 0.28 : 0.1));
  set("--glass-halo", light ? `rgba(255, 255, 255, ${a(0.5 * k)})` : `rgba(0, 0, 0, ${a(0.45 * k)})`);
  root.dataset.glass = light ? "light" : "dark";
}

export function applyGlass(v) {
  if (v === undefined || v === null) return;
  const n = Math.max(0, Math.min(100, Math.round(Number(v)) || 0));
  if (n === level && (n === 0 || root.dataset.glass)) return;
  level = n;
  paint();
}

export const glassLevel = () => level;

// A new theme can flip light and dark: re-derive once when theme.css loads.
const link = document.getElementById("theme-link");
if (link) link.addEventListener("load", () => { if (level) paint(); });
