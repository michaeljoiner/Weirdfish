// The native status bar's mods (#268, docs/MODS.md "The status bar over apps"). The bar over apps is GTK
// (StatusBar in shell/phone-shell.py), not a web page, so a css mod's rules on the status parts are translated here:
// only selectors made of status parts ([data-part="status-clock"], [data-part="status-icons"] [data-part="battery"]),
// only the properties GTK draws the same (the list below), theme variables, mod options and calc() resolved to plain
// values, sizes kept inside the bar's 40 px. Everything else is left out and named in `dropped`, which the Mods app
// shows as "Part of this mod does not show on the status bar over apps". Pure: no files, no state.

// part -> [its own widget, the widgets that draw its text and glyphs (the ones colour and font reach)]
const W = {
  "status-bar": ["window.sbar", ["window.sbar label.sbar-time", "window.sbar label.sbar-pct", "window.sbar .sbar-glyphs", "window.sbar .sbar-batt"]],
  "status-icons": ["window.sbar box.sbar-icons", ["window.sbar box.sbar-icons label.sbar-pct", "window.sbar box.sbar-icons .sbar-glyphs", "window.sbar box.sbar-icons .sbar-batt"]],
  "status-clock": ["window.sbar label.sbar-time", ["window.sbar label.sbar-time"]],
  "battery-percent": ["window.sbar label.sbar-pct", ["window.sbar label.sbar-pct"]],
  "battery": ["window.sbar .sbar-batt", ["window.sbar .sbar-batt"]],
};
export const STATUS_PARTS = Object.keys(W);
// outer parts first, so a rule on the clock wins over one on the whole bar (as on the web page, where it is inherited)
const LEVEL = { "status-bar": 0, "status-icons": 1, "status-clock": 2, "battery-percent": 2, "battery": 2 };
// which part may sit inside which (ancestor selectors)
const INSIDE = { "status-bar": [], "status-icons": ["status-bar"], "status-clock": ["status-bar"], "battery-percent": ["status-bar", "status-icons"], "battery": ["status-bar", "status-icons"] };

const TEXT = new Set(["color", "font-family", "font-size", "font-weight", "font-style", "letter-spacing"]);
const BOX = new Set(["background-color", "background", "opacity", "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
  "margin", "margin-top", "margin-right", "margin-bottom", "margin-left", "border", "border-top", "border-right", "border-bottom", "border-left",
  "border-color", "border-width", "border-style", "border-radius", "min-height"]);
// limits in px: the bar is 40 px tall (STATUS_HEIGHT) and the row sits in it
const MAX = { "font-size": [6, 24], "letter-spacing": [-3, 8], "min-height": [0, 40], "border-radius": [0, 999], "border-width": [0, 3],
  "padding-v": [0, 8], "padding-h": [0, 40], "margin-v": [0, 8], "margin-h": [0, 40] };

const NAMED = new Set(["transparent", "currentcolor", "black", "white", "red", "green", "blue", "yellow", "orange", "purple", "pink", "gray", "grey",
  "silver", "maroon", "olive", "lime", "aqua", "teal", "navy", "fuchsia", "gold", "coral", "tomato", "salmon", "crimson", "orchid", "violet",
  "indigo", "turquoise", "cyan", "magenta", "brown", "tan", "khaki", "chocolate", "skyblue", "steelblue", "royalblue", "dodgerblue",
  "deepskyblue", "hotpink", "deeppink", "limegreen", "seagreen", "springgreen", "darkorange", "orangered", "darkred", "darkgreen", "darkblue",
  "lightgray", "lightgrey", "darkgray", "darkgrey", "dimgray", "dimgrey", "whitesmoke", "beige", "ivory", "lavender", "mintcream", "slategray"]);

// ---- reading the mod's CSS ----

// [{sel, body}] of the top-level rules; at-rules (with or without a block) are counted in `skipped`.
function rules(css) {
  const src = String(css).replace(/\/\*[\s\S]*?\*\//g, " ");
  const out = [];
  let skipped = 0, i = 0;
  while (i < src.length) {
    let j = i, q = null, depth = 0, start = i, open = -1;
    for (; j < src.length; j++) {
      const c = src[j];
      if (q) { if (c === "\\") j++; else if (c === q) q = null; continue; }
      if (c === '"' || c === "'") { q = c; continue; }
      if (c === "{") { if (depth === 0) open = j; depth++; }
      else if (c === "}") { depth--; if (depth === 0) break; }
      else if (c === ";" && depth === 0) break;      // an at-rule statement (@import, @charset)
    }
    const head = open >= 0 ? src.slice(start, open).trim() : src.slice(start, j).trim();
    if (head) {
      if (head.startsWith("@") || open < 0) skipped++;
      else out.push({ sel: head, body: src.slice(open + 1, j) });
    }
    i = j + 1;
  }
  return { list: out, skipped };
}

function splitTop(s, sep) {
  const out = [];
  let q = null, depth = 0, cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { cur += c; if (c === "\\") { cur += s[++i] ?? ""; } else if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === "(" || c === "[") depth++;
    if (c === ")" || c === "]") depth--;
    if (c === sep && depth === 0) { out.push(cur); cur = ""; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

// A selector of status parts only -> the part it styles, or null (another part: not for the bar), or "bad" (a status
// part with more to it than GTK can match: a pseudo-class, a class, a child element).
const COMPOUND = /^(?:\*|[a-z]+)?\[data-part\s*=\s*(["']?)([a-z][a-z-]*)\1\s*\]$/;
function partOfSelector(sel) {
  const toks = sel.trim().replace(/\s*>\s*/g, " ").split(/\s+/).filter(Boolean);
  const names = [];
  let bad = false;
  for (const t of toks) {
    const m = COMPOUND.exec(t);
    if (m) names.push(m[2]);
    else { bad = true; const n = /\[data-part\s*=\s*["']?([a-z][a-z-]*)/.exec(t); names.push(n ? n[1] : null); }
  }
  const last = names.at(-1);
  if (!last || !W[last]) return names.some((n) => n && W[n]) && bad ? "bad" : null;
  if (bad) return "bad";
  const up = names.slice(0, -1);
  if (up.some((n) => !INSIDE[last].includes(n))) return "bad";
  return last;
}

// ---- values ----

const vars = (map) => (name) => (Object.prototype.hasOwnProperty.call(map, name) ? map[name] : undefined);

// var(--x, fallback) -> its value, nested up to 8 deep; undefined when a variable is unknown and has no fallback
function resolveVars(v, get, depth = 0) {
  if (depth > 8) return undefined;
  let out = "", i = 0;
  while (i < v.length) {
    const k = v.indexOf("var(", i);
    if (k < 0) { out += v.slice(i); break; }
    out += v.slice(i, k);
    let d = 1, j = k + 4;
    for (; j < v.length && d; j++) { if (v[j] === "(") d++; else if (v[j] === ")") d--; }
    if (d) return undefined;
    const inner = v.slice(k + 4, j - 1);
    const comma = inner.indexOf(",");
    const name = (comma < 0 ? inner : inner.slice(0, comma)).trim();
    let val = /^--[a-zA-Z0-9_-]+$/.test(name) ? get(name.slice(2)) : undefined;
    if (val === undefined && comma >= 0) val = inner.slice(comma + 1).trim();
    if (val === undefined) return undefined;
    const r = resolveVars(String(val), get, depth + 1);
    if (r === undefined) return undefined;
    out += r;
    i = j;
  }
  return out;
}

// calc(): + - * / and parentheses over numbers with at most one unit; -> "12px" or "1.5"
function calc(expr) {
  const toks = expr.match(/\d*\.?\d+(?:e[+-]?\d+)?(?:px|pt|em|rem|%)?|[-+*/()]|\S/gi) || [];
  let p = 0;
  const num = (t) => { const m = /^(\d*\.?\d+(?:e[+-]?\d+)?)(px|pt|em|rem|%)?$/i.exec(t); return m ? { n: Number(m[1]), u: (m[2] || "").toLowerCase() } : null; };
  const unit = (a, b, op) => {
    if (op === "*") { if (a.u && b.u) throw 0; return a.u || b.u; }
    if (op === "/") { if (b.u) throw 0; return a.u; }
    if (a.u && b.u && a.u !== b.u) throw 0;
    if ((a.u || b.u) && (!a.u || !b.u) && a.n !== 0 && b.n !== 0) throw 0;
    return a.u || b.u;
  };
  function prim() {
    const t = toks[p++];
    if (t === "(") { const v = sum(); if (toks[p++] !== ")") throw 0; return v; }
    if (t === "-") { const v = prim(); return { n: -v.n, u: v.u }; }
    const v = t && num(t);
    if (!v) throw 0;
    return v;
  }
  function prod() {
    let a = prim();
    while (toks[p] === "*" || toks[p] === "/") { const op = toks[p++]; const b = prim(); a = { n: op === "*" ? a.n * b.n : a.n / b.n, u: unit(a, b, op) }; }
    return a;
  }
  function sum() {
    let a = prod();
    while (toks[p] === "+" || toks[p] === "-") { const op = toks[p++]; const b = prod(); a = { n: op === "+" ? a.n + b.n : a.n - b.n, u: unit(a, b, op) }; }
    return a;
  }
  try {
    const v = sum();
    if (p !== toks.length || !Number.isFinite(v.n)) return null;
    return String(Math.round(v.n * 100) / 100) + v.u;
  } catch { return null; }
}
function resolveCalc(v) {
  for (let guard = 0; guard < 20; guard++) {
    const k = v.search(/calc\(/i);
    if (k < 0) return v;
    let d = 1, j = k + 5;
    for (; j < v.length && d; j++) { if (v[j] === "(") d++; else if (v[j] === ")") d--; }
    if (d) return null;
    const inner = v.slice(k + 5, j - 1).replace(/calc\(/gi, "(");
    const r = calc(inner);
    if (r == null) return null;
    v = v.slice(0, k) + r + v.slice(j);
  }
  return null;
}

const hex = (s) => /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(s);
function hslToRgb(h, s, l) {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = (n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))));
  return [f(0), f(8), f(4)];
}
function color(s) {
  s = s.trim();
  if (hex(s)) return s;
  if (NAMED.has(s.toLowerCase())) return s.toLowerCase() === "currentcolor" ? "currentColor" : s.toLowerCase();
  let m = /^rgba?\(\s*([\d.]+%?)\s*[, ]\s*([\d.]+%?)\s*[, ]\s*([\d.]+%?)\s*(?:[,/]\s*([\d.]+%?))?\s*\)$/i.exec(s);
  if (m) {
    const ch = (x) => Math.max(0, Math.min(255, Math.round(x.endsWith("%") ? parseFloat(x) * 2.55 : parseFloat(x))));
    const al = m[4] == null ? 1 : Math.max(0, Math.min(1, m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4])));
    return al === 1 ? `rgb(${ch(m[1])}, ${ch(m[2])}, ${ch(m[3])})` : `rgba(${ch(m[1])}, ${ch(m[2])}, ${ch(m[3])}, ${al})`;
  }
  m = /^hsla?\(\s*([\d.]+)(?:deg)?\s*[, ]\s*([\d.]+)%\s*[, ]\s*([\d.]+)%\s*(?:[,/]\s*([\d.]+%?))?\s*\)$/i.exec(s);
  if (m) {
    const [r, g, b] = hslToRgb(Number(m[1]) % 360, Math.min(100, Number(m[2])), Math.min(100, Number(m[3])));
    const al = m[4] == null ? 1 : Math.max(0, Math.min(1, m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4])));
    return al === 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${al})`;
  }
  return null;
}
// a length in px (pt, em and rem become px at the bar's 15 px text); null when it isn't one
function px(s) {
  s = s.trim();
  if (s === "0") return 0;
  const m = /^(-?\d*\.?\d+)(px|pt|em|rem)$/i.exec(s);
  if (!m) return null;
  const n = Number(m[1]), u = m[2].toLowerCase();
  return Math.round((u === "px" ? n : u === "pt" ? n * 4 / 3 : n * 15) * 100) / 100;
}
const inRange = (n, [lo, hi]) => n != null && n >= lo && n <= hi;
const fmt = (n) => `${n}px`;

// one declaration -> [[prop, value], ...] for GTK, or a reason it was left out
function translate(prop, raw) {
  const v = raw.trim();
  switch (prop) {
    case "color": case "background-color": case "border-color": { const c = color(v); return c ? [[prop, c]] : `${prop}: ${v}`; }
    case "background": { const c = color(v); return c ? [["background-color", c], ["background-image", "none"]] : `background: ${v} (only a plain colour)`; }
    case "opacity": { const n = Number(v.endsWith("%") ? parseFloat(v) / 100 : v); return Number.isFinite(n) && n >= 0 && n <= 1 ? [[prop, String(n)]] : `opacity: ${v}`; }
    case "font-family": {
      const fams = splitTop(v, ",").map((x) => x.trim()).filter(Boolean);
      if (!fams.length || fams.length > 6 || !fams.every((f) => /^"[^"\\]{1,60}"$|^'[^'\\]{1,60}'$|^[a-zA-Z][a-zA-Z0-9 -]{0,60}$/.test(f))) return `font-family: ${v}`;
      return [[prop, fams.map((f) => (f.startsWith("'") ? `"${f.slice(1, -1)}"` : f)).join(", ")]];
    }
    case "font-size": { const n = px(v); return inRange(n, MAX["font-size"]) ? [[prop, fmt(n)]] : `font-size: ${v} (${MAX["font-size"].join(" to ")} px)`; }
    case "font-weight": return /^(normal|bold|bolder|lighter|[1-9]00)$/.test(v) ? [[prop, v]] : `font-weight: ${v}`;
    case "font-style": return /^(normal|italic|oblique)$/.test(v) ? [[prop, v]] : `font-style: ${v}`;
    case "letter-spacing": { const n = v === "normal" ? 0 : px(v); return inRange(n, MAX["letter-spacing"]) ? [[prop, fmt(n)]] : `letter-spacing: ${v}`; }
    case "min-height": { const n = px(v); return inRange(n, MAX["min-height"]) ? [[prop, fmt(n)]] : `min-height: ${v} (at most 40 px)`; }
    case "border-radius": {
      const ns = v.split(/\s+/).map((x) => (x.endsWith("%") ? (parseFloat(x) >= 50 ? 999 : null) : px(x)));
      return ns.length <= 4 && ns.every((n) => inRange(n, MAX["border-radius"])) ? [[prop, ns.map(fmt).join(" ")]] : `border-radius: ${v}`;
    }
    case "border-width": { const ns = v.split(/\s+/).map(px); return ns.length <= 4 && ns.every((n) => inRange(n, MAX["border-width"])) ? [[prop, ns.map(fmt).join(" ")]] : `border-width: ${v} (at most 3 px)`; }
    case "border-style": return /^(none|solid|dashed|dotted|double)$/.test(v) ? [[prop, v]] : `border-style: ${v}`;
    case "border": case "border-top": case "border-right": case "border-bottom": case "border-left": {
      if (v === "none" || v === "0") return [[prop, "none"]];
      let w = null, st = null, c = null;
      for (const t of splitTop(v, " ").map((x) => x.trim()).filter(Boolean)) {
        if (w == null && px(t) != null) w = px(t);
        else if (st == null && /^(none|solid|dashed|dotted|double)$/.test(t)) st = t;
        else if (c == null && color(t)) c = color(t);
        else return `${prop}: ${v}`;
      }
      if (w != null && !inRange(w, MAX["border-width"])) return `${prop}: ${v} (at most 3 px)`;
      return [[prop, [w != null ? fmt(w) : null, st, c].filter(Boolean).join(" ")]];
    }
  }
  const box = /^(padding|margin)(?:-(top|right|bottom|left))?$/.exec(prop);
  if (box) {
    const ns = v.split(/\s+/).map(px);
    if (!ns.length || ns.length > 4 || ns.some((n) => n == null)) return `${prop}: ${v}`;
    const side = box[2];
    // which of the values are vertical: one side, or the 1 to 4 value shorthand
    const vert = side ? [side === "top" || side === "bottom"] : [[true], [true, false], [true, false, true], [true, false, true, false]][ns.length - 1];
    const ok = ns.every((n, i) => inRange(n, MAX[`${box[1]}-${vert[i] ? "v" : "h"}`]));
    return ok ? [[prop, ns.map(fmt).join(" ")]] : `${prop}: ${v} (the bar is 40 px tall)`;
  }
  return `${prop}`;
}

// translateMod(css, {vars, id, options}) -> {rules: [{part, level, sel, decls: [[prop, value]]}], dropped: [reasons], parts}
// vars: the theme's custom properties without the leading "--" ({text: "#EDEDEA", ...}); options become
// --mod-<id>-<name> like on the pages.
export function translateMod(css, { vars: theme = {}, id = "", options = {} } = {}) {
  const map = { u: "1", t: "1", "ui-scale": "1", "text-scale": "1", ...theme };
  for (const [k, v] of Object.entries(options || {})) if (/^[a-z][a-z0-9-]{0,40}$/.test(k) && (typeof v === "string" || typeof v === "number")) map[`mod-${id}-${k}`] = String(v);
  const get = vars(map);
  const { list } = rules(css);
  const out = [], dropped = new Set(), parts = new Set();
  for (const r of list) {
    const targets = new Set();
    for (const s of splitTop(r.sel, ",")) {
      const p = partOfSelector(s);
      if (p === "bad") dropped.add(`selector ${s.trim().slice(0, 60)}`);
      else if (p) targets.add(p);
    }
    if (!targets.size) continue;
    const decls = [];
    for (const d of splitTop(r.body, ";")) {
      const c = d.indexOf(":");
      if (c < 0) continue;
      const prop = d.slice(0, c).trim().toLowerCase();
      let raw = d.slice(c + 1).replace(/!\s*important\s*$/i, "").trim();
      if (!prop || prop.startsWith("--")) continue;          // a custom property: used through var() above, not drawn
      if (!TEXT.has(prop) && !BOX.has(prop)) { dropped.add(prop); continue; }
      const rv = resolveVars(raw, get);
      if (rv === undefined) { dropped.add(`${prop}: ${raw.slice(0, 40)} (unknown variable)`); continue; }
      raw = resolveCalc(rv);
      if (raw == null) { dropped.add(`${prop}: ${rv.slice(0, 40)} (calc)`); continue; }
      const t = translate(prop, raw);
      if (typeof t === "string") { dropped.add(t.slice(0, 80)); continue; }
      decls.push(...t);
    }
    if (!decls.length) continue;
    for (const part of targets) {
      parts.add(part);
      const [own, leaves] = W[part];
      const text = decls.filter(([p]) => TEXT.has(p)), box = decls.filter(([p]) => !TEXT.has(p));
      // margin on the bar's window would move it off its edge: the bar keeps its place
      const boxOk = part === "status-bar" ? box.filter(([p]) => !p.startsWith("margin")) : box;
      if (boxOk.length < box.length) dropped.add("margin on the status bar");
      if (leaves.length === 1 && leaves[0] === own) { const all = decls.filter((d) => text.includes(d) || boxOk.includes(d)); out.push({ part, level: LEVEL[part], sel: own, decls: all }); continue; }
      if (boxOk.length) out.push({ part, level: LEVEL[part], sel: own, decls: boxOk });
      if (text.length) out.push({ part, level: LEVEL[part], sel: leaves.join(", "), decls: text });
    }
  }
  return { rules: out, dropped: [...dropped], parts: [...parts] };
}

// The theme's custom properties from theme.css (the first :root block and any later ones), without "--".
export function themeVars(css) {
  const out = {};
  for (const b of String(css || "").matchAll(/:root\s*\{([^}]*)\}/g))
    for (const m of b[1].matchAll(/--([a-zA-Z0-9_-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

// The whole GTK sheet: mods in order, outer parts first within the sheet so inner ones win, each rule marked with its
// mod. mods: [{id, css, options}]. -> {css, byMod: {id: {dropped, parts}}}
export function statusSheet(mods, { vars: theme = {}, version = "" } = {}) {
  const all = [], byMod = {};
  mods.forEach((m, order) => {
    const t = translateMod(m.css, { vars: theme, id: m.id, options: m.options });
    byMod[m.id] = { dropped: t.dropped, parts: t.parts };
    for (const r of t.rules) all.push({ ...r, id: m.id, order });
  });
  all.sort((a, b) => a.level - b.level || a.order - b.order);
  const body = all.map((r) => `/* mod: ${r.id} */\n${r.sel} { ${r.decls.map(([p, v]) => `${p}: ${v};`).join(" ")} }`).join("\n");
  return { css: `/* v: ${version} */\n` + (body ? body + "\n" : "/* no mods */\n"), byMod };
}
