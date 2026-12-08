// Maps app back end (apps/maps): map tiles with a disk cache, place search, reverse geocoding, routing, saved places,
// the compass heading and a screen-awake hold for navigation. The page never calls a remote host itself.
//
//   GET  /api/maps/style.json[?dark=1]    -> the MapLibre style (OpenFreeMap Liberty, vendored), every URL pointed here; dark
//                                            recolours it. The map page draws with MapLibre GL (#319).
//   GET  /api/maps/v/{z}/{x}/{y}.pbf      -> OpenFreeMap vector tile (z 0..14), gzipped; cached in ~/.cache/phone-maps/v (7 days
//                                            fresh, an older copy is served at once and refreshed, 404 when never seen). 400 MB cap.
//   GET  /api/maps/fonts/{stack}/{range}.pbf, /api/maps/sprite/ofm[@2x].{json,png}, /api/maps/ne/{z}/{x}/{y}.png
//                                         -> label glyphs, POI icons and Natural Earth relief, cached in ~/.cache/phone-maps/res.
//   GET  /api/maps/search?q=&lat=&lon=[&suggest=1] -> {ok, results:[{id, name, sub, lat, lon, kind, bbox?}], source}
//                                            Photon (as-you-type) or Nominatim (a full search), biased to lat/lon; offline: {ok:false, offline:true}
//   GET  /api/maps/reverse?lat=&lon=       -> {ok, place:{name, address, lat, lon, kind?, offline?}} Nominatim, else the offline GeoNames town
//   GET  /api/maps/route?from=lat,lon&to=lat,lon[&via=lat,lon]&mode=driving|walking|cycling
//                                          -> {ok, routes:[{distance, duration, geometry:[[lat,lon]], steps:[{text, road, type, modifier,
//                                            distance, duration, at:[lat,lon], i}]}]} (routing.openstreetmap.de OSRM; i = index into geometry)
//   GET  /api/maps/places                  -> {ok, home, work, favorites:[{id,name,lat,lon,address?}], recents:[{id,name,sub,lat,lon,t}]}
//   POST /api/maps/places {action: set-home|set-work|clear-home|clear-work|add-fav|remove-fav|recent|clear-recents, place?, id?}
//                                          Saved places live in ~/.local/share/phone/maps.json (atomic writes).
//   GET  /api/maps/heading                 -> {ok, heading|null, at}: compass degrees from iio-sensor-proxy; the sensor is claimed
//                                            while polled and released 6 s after the last request.
//   POST /api/maps/awake {on, voice?}      -> {ok}: holds an idle inhibitor (the screen stays on) for navigation; released
//                                            after 90 s without a refresh. voice: true also keeps the speech voice loaded.
//   POST /api/maps/say {text}              -> {ok, busy?: assistant|call, replaced?, error?} after the prompt played:
//                                            a spoken direction with the assistant's voice (assistant.mjs announce()).
//   POST /api/maps/copy {text}             -> {ok}: text to the Wayland clipboard.
// Docs: docs/APPS.md (Maps), docs/GPS.md.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import zlib from "node:zlib";
import { HOME, STATE_DIR, ENV } from "./util.mjs";
import { placeName } from "./placename.mjs";

// OSM tile and Nominatim policy: an identifying agent with a contact; the same for every phone that runs this.
const UA = "PhoneOS-Maps/1.0";
const CACHE = path.join(HOME, ".cache/phone-maps/v");          // vector tiles z/x/y.pbf.gz
const DB = path.join(STATE_DIR, "maps.json");
const TILE_FRESH_MS = 7 * 86400000;
const TILE_CAP = 400 * 1024 * 1024;

const json = (res, v, code = 200) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(v)); };
const num = (v) => (v == null || v === "" ? NaN : Number(v));
const okLL = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
const readBody = (req) => new Promise((res) => {
  let s = "";
  req.on("data", (c) => { s += c; if (s.length > 100000) req.destroy(); });
  req.on("end", () => { try { res(s ? JSON.parse(s) : {}); } catch { res({}); } });
});
const net = (url, ms = 9000) => fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "en" }, signal: AbortSignal.timeout(ms) });

// ---- map data ----------------------------------------------------------------------------------------------------
// Vector tiles (OpenMapTiles schema) from OpenFreeMap, no key, drawn by MapLibre GL in the page (#319). Every file the
// map needs comes through here and is kept on disk, so places seen once still draw offline: tiles 7 days fresh (an
// older copy is served at once and refreshed behind it, or kept when the network is down), glyphs, sprites and
// Natural Earth relief for a year. Tiles are stored gzipped, the way they come, and sent gzipped.
const OFM = "https://tiles.openfreemap.org";
const STYLE_FILE = path.join(path.dirname(new URL(import.meta.url).pathname), "../apps/maps/vendor/liberty-style.json");
const RES = path.join(HOME, ".cache/phone-maps/res");
const YEAR_MS = 365 * 86400000;
const inflight = new Map();
let active = 0;
const waiting = [];
const slot = () => new Promise((r) => { if (active < 6) { active++; r(); } else waiting.push(r); });
// newest first: after a pinch or a fling the tiles of the view the finger left on come before the ones it passed (#91)
const release = () => { const n = waiting.pop(); if (n) n(); else active--; };
let writes = 0, pruning = false;

async function prune() {
  if (pruning) return;
  pruning = true;
  try {
    const files = [];
    let total = 0;
    for (const z of await fsp.readdir(CACHE)) for (const x of await fsp.readdir(path.join(CACHE, z)).catch(() => [])) {
      for (const y of await fsp.readdir(path.join(CACHE, z, x)).catch(() => [])) {
        const f = path.join(CACHE, z, x, y);
        const st = await fsp.stat(f).catch(() => null);
        if (st) { files.push([f, st.mtimeMs, st.size]); total += st.size; }
      }
    }
    if (total > TILE_CAP) {
      files.sort((a, b) => a[1] - b[1]);
      for (const [f, , s] of files) { await fsp.unlink(f).catch(() => {}); total -= s; if (total < TILE_CAP * 0.8) break; }
    }
  } catch {} finally { pruning = false; }
}

// One download into the cache (gzip: stored compressed). Several askers of the same file share it.
function download(url, file, gzip) {
  if (inflight.has(file)) return inflight.get(file);
  const p = (async () => {
    await slot();
    try {
      const r = await net(url, 15000);
      if (!r.ok) return null;
      let buf = Buffer.from(await r.arrayBuffer());
      if (!buf.length) return null;
      if (gzip) buf = zlib.gzipSync(buf, { level: 6 });
      await fsp.mkdir(path.dirname(file), { recursive: true });
      const tmp = file + "." + process.pid + ".tmp";
      await fsp.writeFile(tmp, buf); await fsp.rename(tmp, file);
      if (file.startsWith(CACHE) && ++writes % 400 === 0) prune();
      return buf;
    } catch { return null; } finally { release(); inflight.delete(file); }
  })();
  inflight.set(file, p);
  return p;
}
// The cached copy (refreshed behind it when older than fresh), else a download. url may be a function (async).
async function cached(file, url, fresh, gzip) {
  const st = await fsp.stat(file).catch(() => null);
  let buf = null, stale = false;
  if (st) { buf = await fsp.readFile(file).catch(() => null); stale = Date.now() - st.mtimeMs > fresh; }
  const u = async () => (typeof url === "function" ? url() : url);
  if (buf && stale) u().then((x) => x && download(x, file, gzip)).catch(() => {});
  else if (!buf) { const x = await u().catch(() => null); buf = x ? await download(x, file, gzip) : null; }
  return { buf, stale };
}
function send(res, buf, type, opts = {}) {
  if (!buf) { res.writeHead(404, { "Cache-Control": "no-store" }); res.end(); return; }
  const h = { "Content-Type": type, "Cache-Control": opts.stale ? "no-store" : "max-age=86400", "Content-Length": buf.length };
  if (opts.gzip) h["Content-Encoding"] = "gzip";
  res.writeHead(200, h); res.end(buf);
}

// The tile URL changes with each OpenFreeMap planet build: read from its TileJSON, kept a day (an old one still works).
let tileTpl = null, tileTplAt = 0;
async function tileUrl(z, x, y) {
  if (!tileTpl || Date.now() - tileTplAt > 86400000) {
    const { buf } = await cached(path.join(RES, "planet.json"), OFM + "/planet", 86400000, false);
    try { const t = JSON.parse(buf).tiles[0]; if (t && t.startsWith(OFM + "/")) { tileTpl = t; tileTplAt = Date.now(); } } catch {}
  }
  return tileTpl ? tileTpl.replace("{z}", z).replace("{x}", x).replace("{y}", y) : null;
}
async function serveVector(res, z, x, y) {
  const n = 2 ** z;
  if (!(z >= 0 && z <= 14 && x >= 0 && x < n && y >= 0 && y < n)) { res.writeHead(400); res.end(); return; }
  const { buf, stale } = await cached(path.join(CACHE, String(z), String(x), y + ".pbf.gz"), () => tileUrl(z, x, y), TILE_FRESH_MS, true);
  send(res, buf, "application/x-protobuf", { gzip: true, stale });
}

// ---- the style -----------------------------------------------------------------------------------------------------
// OpenFreeMap's Liberty style (vendor/liberty-style.json, BSD-3-Clause and CC BY 4.0, vendor/LICENSE-openfreemap-
// styles.md) with every URL pointed at this server. Dark: each colour goes through the same change the map's dark
// look always had (invert, hue turned 180, brightness .92, contrast .88, saturation .8; the PNG tiles had it before #319).
const DARK = (() => {
  const c = Math.cos(Math.PI), sn = Math.sin(Math.PI);
  const hue = [[0.213 + c * 0.787 - sn * 0.213, 0.715 - c * 0.715 - sn * 0.715, 0.072 - c * 0.072 + sn * 0.928],
    [0.213 - c * 0.213 + sn * 0.143, 0.715 + c * 0.285 + sn * 0.140, 0.072 - c * 0.072 - sn * 0.283],
    [0.213 - c * 0.213 - sn * 0.787, 0.715 - c * 0.715 + sn * 0.715, 0.072 + c * 0.928 + sn * 0.072]];
  const s = 0.8, sat = [[0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s], [0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s],
    [0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s]];
  const cl = (v) => Math.min(1, Math.max(0, v));
  const ap = (m, v) => m.map((r) => cl(r[0] * v[0] + r[1] * v[1] + r[2] * v[2]));
  return (r, g, b) => {
    let v = [1 - r / 255, 1 - g / 255, 1 - b / 255];
    v = ap(hue, v);
    v = v.map((x) => cl(x * 0.92));
    v = v.map((x) => cl((x - 0.5) * 0.88 + 0.5));
    v = ap(sat, v);
    return v.map((x) => Math.round(x * 255));
  };
})();
// A CSS colour as [r, g, b, a] (hex, rgb(a), hsl(a)); null for anything else.
export function parseColor(s) {
  if (typeof s !== "string") return null;
  let m = /^#([0-9a-f]{3,8})$/i.exec(s.trim());
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
    if (h.length !== 6 && h.length !== 8) return null;
    const v = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    return [...v, h.length === 8 ? parseInt(h.slice(6), 16) / 255 : 1];
  }
  m = /^(rgba?|hsla?)\(\s*([^)]*)\)$/i.exec(s.trim());
  if (!m) return null;
  const p = m[2].split(/\s*[,/]\s*|\s+/).filter(Boolean);
  if (p.length < 3) return null;
  const a = p.length > 3 ? parseFloat(p[3]) * (p[3].endsWith("%") ? 0.01 : 1) : 1;
  if (m[1][0].toLowerCase() === "r") return [...p.slice(0, 3).map((x) => Math.round(parseFloat(x) * (x.endsWith("%") ? 2.55 : 1))), a];
  const H = parseFloat(p[0]) / 360, S = parseFloat(p[1]) / 100, L = parseFloat(p[2]) / 100;
  const q = L < 0.5 ? L * (1 + S) : L + S - L * S, pp = 2 * L - q;
  const f = (t) => { t = (t + 1) % 1; return t < 1 / 6 ? pp + (q - pp) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? pp + (q - pp) * (2 / 3 - t) * 6 : pp; };
  return [f(H + 1 / 3), f(H), f(H - 1 / 3)].map((x) => Math.round(x * 255)).concat(a);
}
export function darkColor(s) {
  const c = parseColor(s);
  if (!c) return s;
  const [r, g, b] = DARK(c[0], c[1], c[2]);
  return c[3] >= 1 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${+c[3].toFixed(3)})`;
}
const darkAll = (v) => (typeof v === "string" ? darkColor(v) : Array.isArray(v) ? v.map(darkAll) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, darkAll(x)])) : v);

let styleSrc = null;
export function buildStyle(dark) {
  if (!styleSrc) styleSrc = JSON.parse(fs.readFileSync(STYLE_FILE, "utf8"));
  const s = structuredClone(styleSrc);
  s.glyphs = "/api/maps/fonts/{fontstack}/{range}.pbf";
  s.sprite = "/api/maps/sprite/ofm";
  for (const [id, src] of Object.entries(s.sources)) {
    if (src.type === "vector") {
      delete src.url;
      Object.assign(src, { tiles: ["/api/maps/v/{z}/{x}/{y}.pbf"], minzoom: 0, maxzoom: 14,
        attribution: '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> <a href="https://www.openmaptiles.org/" target="_blank">&copy; OpenMapTiles</a> Data from <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>' });
    } else if (src.type === "raster" && /natural_earth\/ne2sr/.test((src.tiles || [])[0] || "")) src.tiles = ["/api/maps/ne/{z}/{x}/{y}.png"];
    else delete s.sources[id];
  }
  s.layers = s.layers.filter((l) => !l.source || s.sources[l.source]);
  if (dark) {
    for (const l of s.layers) {
      if (l.paint) l.paint = darkAll(l.paint);
      if (l.type === "raster") l.paint = { ...l.paint, "raster-brightness-max": 0.3, "raster-saturation": -0.4 };
      if (l.type === "symbol" && l.layout && l.layout["icon-image"]) l.paint = { ...l.paint, "icon-opacity": 0.8 };
    }
  }
  return s;
}
// After a style is asked for: the label glyphs every view needs (Latin, punctuation) fetched once, so a phone that
// has opened the map online keeps its street names offline.
let warmed = false;
function warmGlyphs() {
  if (warmed) return;
  warmed = true;
  for (const f of ["Noto Sans Regular", "Noto Sans Bold", "Noto Sans Italic"]) for (const r of ["0-255", "256-511", "8192-8447"]) serveFont(null, f, r);
}
async function serveFont(res, stack, range) {
  // a stack is a comma list; OpenFreeMap answers each font, the first is enough for Liberty's single-font stacks
  const font = stack.split(",")[0].trim();
  if (!/^[\w ]{1,60}$/.test(font) || !/^\d{1,5}-\d{1,5}$/.test(range)) { if (res) { res.writeHead(400); res.end(); } return; }
  const { buf, stale } = await cached(path.join(RES, "fonts", font, range + ".pbf"), `${OFM}/fonts/${encodeURIComponent(font)}/${range}.pbf`, YEAR_MS, false);
  if (res) send(res, buf, "application/x-protobuf", { stale });
}
async function serveSprite(res, name) {
  const m = /^ofm(@2x)?\.(json|png)$/.exec(name);
  if (!m) { res.writeHead(400); res.end(); return; }
  const sp = /\/sprites\/([\w-]+)\//.exec(styleSrc?.sprite || JSON.parse(fs.readFileSync(STYLE_FILE, "utf8")).sprite);
  const { buf, stale } = await cached(path.join(RES, "sprite", name), `${OFM}/sprites/${sp ? sp[1] : "ofm_f384"}/${name}`, 30 * 86400000, false);
  send(res, buf, m[2] === "json" ? "application/json" : "image/png", { stale });
}
async function serveNE(res, z, x, y) {
  const n = 2 ** z;
  if (!(z >= 0 && z <= 6 && x >= 0 && x < n && y >= 0 && y < n)) { res.writeHead(400); res.end(); return; }
  const { buf, stale } = await cached(path.join(RES, "ne", String(z), String(x), y + ".png"), `${OFM}/natural_earth/ne2sr/${z}/${x}/${y}.png`, YEAR_MS, false);
  send(res, buf, "image/png", { stale });
}
// The raster PNG cache from before #319 (~/.cache/phone-maps/tiles/z/x/y.png) is not used any more.
let oldGone = false;
function dropOldTiles() {
  if (oldGone) return;
  oldGone = true;
  fsp.rm(path.join(HOME, ".cache/phone-maps/tiles"), { recursive: true, force: true }).catch(() => {});
}

// ---- search and reverse ----------------------------------------------------------------------------------------
const memo = new Map();
const remember = (k, v) => { if (memo.size > 300) memo.delete(memo.keys().next().value); memo.set(k, { v, at: Date.now() }); return v; };
const recall = (k, ttl) => { const m = memo.get(k); return m && Date.now() - m.at < ttl ? m.v : null; };
let nominatimAt = 0;
async function nominatim(url) {
  const wait = nominatimAt + 1100 - Date.now();
  nominatimAt = Math.max(Date.now(), nominatimAt) + (wait > 0 ? 1100 : 0);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const r = await net(url);
  if (!r.ok) throw new Error("http " + r.status);
  return r.json();
}

const join = (...a) => a.filter((s, i) => s && a.indexOf(s) === i).join(", ");
function photonResult(f) {
  const p = f.properties || {}, c = f.geometry?.coordinates;
  if (!c) return null;
  const street = p.street ? (p.housenumber ? p.housenumber + " " : "") + p.street : "";
  const name = p.name || street || p.city || p.state || "";
  const sub = join(p.name ? street : "", p.district, p.city !== name ? p.city : "", p.state, p.country);
  const e = p.extent;   // [west, north, east, south]
  return { id: `${p.osm_type || "x"}${p.osm_id || ""}`, name, sub, lat: c[1], lon: c[0], kind: p.osm_value || p.osm_key || "",
    bbox: e && e.length === 4 ? [e[3], e[0], e[1], e[2]] : undefined };
}
function nomResult(p) {
  const parts = String(p.display_name || "").split(", ");
  const a = p.address || {};
  const road = a.road ? (a.house_number ? a.house_number + " " : "") + a.road : "";
  const name = p.name || road || parts[0] || "";
  return { id: `${p.osm_type || "x"}${p.osm_id || ""}`, name, sub: parts.slice(name === parts[0] ? 1 : 0).join(", "), lat: Number(p.lat), lon: Number(p.lon),
    kind: p.type || "", bbox: p.boundingbox ? [Number(p.boundingbox[0]), Number(p.boundingbox[2]), Number(p.boundingbox[1]), Number(p.boundingbox[3])] : undefined };
}

async function search(q, lat, lon, suggest) {
  q = String(q || "").trim().slice(0, 200);
  if (q.length < 2) return { ok: true, results: [] };
  const k = `s|${suggest ? 1 : 0}|${q.toLowerCase()}|${Number.isFinite(lat) ? lat.toFixed(1) + "," + lon.toFixed(1) : ""}`;
  const hit = recall(k, 10 * 60000);
  if (hit) return hit;
  const bias = okLL(lat, lon) ? `&lat=${lat}&lon=${lon}` : "";
  try {
    const r = await net(`https://photon.komoot.io/api/?limit=${suggest ? 6 : 10}&q=${encodeURIComponent(q)}${bias}`);
    if (!r.ok) throw new Error("photon " + r.status);
    const j = await r.json();
    const results = (j.features || []).map(photonResult).filter((x) => x && x.name);
    if (results.length || suggest) return remember(k, { ok: true, results, source: "photon" });
  } catch { /* fall through to Nominatim */ }
  try {
    const view = okLL(lat, lon) ? `&viewbox=${lon - 1},${lat + 1},${lon + 1},${lat - 1}` : "";
    const j = await nominatim(`https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=10&q=${encodeURIComponent(q)}${view}`);
    return remember(k, { ok: true, results: j.map(nomResult).filter((x) => x.name), source: "nominatim" });
  } catch { return { ok: false, offline: true, error: "Search needs a network connection." }; }
}

async function reverse(lat, lon) {
  if (!okLL(lat, lon)) return { ok: false, error: "lat and lon are needed" };
  const k = `r|${lat.toFixed(5)},${lon.toFixed(5)}`;
  const hit = recall(k, 3600000);
  if (hit) return hit;
  try {
    const j = await nominatim(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&addressdetails=1&lat=${lat}&lon=${lon}`);
    if (j.error) throw new Error(j.error);
    const r = nomResult(j);
    const a = j.address || {};
    const name = j.name || (a.road ? (a.house_number ? a.house_number + " " : "") + a.road : "") || r.name || "Dropped pin";
    const place = { name, address: String(j.display_name || ""), lat, lon, kind: j.type || "", city: a.city || a.town || a.village || "" };
    return remember(k, { ok: true, place });
  } catch {
    const pl = placeName(lat, lon);
    return { ok: true, place: { name: "Dropped pin", address: pl ? join(pl.name, pl.region, pl.country) : "", lat, lon, offline: true } };
  }
}

// ---- routing ---------------------------------------------------------------------------------------------------
const PROFILES = { driving: "routed-car", walking: "routed-foot", cycling: "routed-bike" };
const ORD = ["", "first", "second", "third", "fourth", "fifth"];
function stepText(s) {
  const m = s.maneuver || {}, road = s.name || "", mod = m.modifier || "", t = m.type;
  const on = road ? ` onto ${road}` : "", along = road ? ` on ${road}` : "";
  const dir = mod === "uturn" ? "Make a U-turn" : mod === "straight" ? "Continue straight" : mod ? `Turn ${mod}` : "Continue";
  switch (t) {
    case "depart": return `Head ${m.bearing_after != null ? compass(m.bearing_after) : "out"}${along}`;
    case "arrive": return mod === "left" ? "Arrive, the destination is on your left" : mod === "right" ? "Arrive, the destination is on your right" : "Arrive at your destination";
    case "turn": return mod === "straight" ? `Continue straight${along}` : `${dir}${on}`;
    case "new name": return `Continue${on || " straight"}`;
    case "continue": return mod === "straight" || !mod ? `Continue${along}` : `${dir}${on}`;
    case "merge": return `Merge${mod && mod !== "straight" ? " " + mod : ""}${on}`;
    case "on ramp": return `Take the ramp${mod && mod !== "straight" ? " on the " + mod : ""}${on}`;
    case "off ramp": return `Take the exit${mod && mod !== "straight" ? " on the " + mod : ""}${road ? " toward " + road : ""}`;
    case "fork": return `Keep ${mod === "straight" ? "straight" : mod || "going"} at the fork${on}`;
    case "end of road": return `${dir} at the end of the road${on}`;
    case "roundabout": case "rotary": case "roundabout turn": return m.exit ? `At the roundabout take the ${ORD[m.exit] || m.exit + "th"} exit${on}` : `Enter the roundabout${on}`;
    case "exit roundabout": case "exit rotary": return `Exit the roundabout${on}`;
    default: return `${dir}${on}`;
  }
}
function compass(b) { return ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"][Math.round(b / 45) % 8]; }

async function route(from, to, mode, via) {
  if (!from || !to) return { ok: false, error: "from and to are needed" };
  const prof = PROFILES[mode] || PROFILES.driving;
  const pts = [from, ...(via ? [via] : []), to].map((p) => `${p[1].toFixed(6)},${p[0].toFixed(6)}`).join(";");
  let j;
  try {
    const r = await net(`https://routing.openstreetmap.de/${prof}/route/v1/driving/${pts}?overview=full&geometries=geojson&steps=true&alternatives=${via ? "false" : "true"}`, 15000);
    j = await r.json();
  } catch { return { ok: false, offline: true, error: "Directions need a network connection." }; }
  if (j.code !== "Ok" || !j.routes?.length) return { ok: false, error: j.code === "NoRoute" ? "No route found between those places." : j.message || "No route found." };
  const routes = j.routes.slice(0, 3).map((rt) => {
    const geometry = rt.geometry.coordinates.map((c) => [c[1], c[0]]);
    const steps = [];
    let idx = 0;
    for (const leg of rt.legs) for (const s of leg.steps) {
      const loc = s.maneuver.location;
      // index of the geometry point nearest this maneuver, searched forward from the previous step
      let best = idx, bd = Infinity;
      for (let i = idx; i < geometry.length; i++) {
        const d = (geometry[i][0] - loc[1]) ** 2 + (geometry[i][1] - loc[0]) ** 2;
        if (d < bd) { bd = d; best = i; if (d < 1e-12) break; }
        else if (bd < 1e-8 && d > bd * 4 && i - best > 40) break;
      }
      idx = best;
      steps.push({ text: stepText(s), road: s.name || "", type: s.maneuver.type, modifier: s.maneuver.modifier || "", distance: Math.round(s.distance), duration: Math.round(s.duration), at: [loc[1], loc[0]], i: best });
    }
    return { distance: Math.round(rt.distance), duration: Math.round(rt.duration), geometry, steps };
  });
  return { ok: true, routes };
}

// ---- saved places ----------------------------------------------------------------------------------------------
let db = null;
function load() {
  if (db) return db;
  try { db = JSON.parse(fs.readFileSync(DB, "utf8")); } catch { db = {}; }
  db.favorites = Array.isArray(db.favorites) ? db.favorites : [];
  db.recents = Array.isArray(db.recents) ? db.recents : [];
  return db;
}
function save() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = DB + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1)); fs.renameSync(tmp, DB);
}
function cleanPlace(p) {
  if (!p || typeof p !== "object") return null;
  const lat = Number(p.lat), lon = Number(p.lon);
  if (!okLL(lat, lon)) return null;
  const out = { name: String(p.name || "Saved place").slice(0, 120), lat, lon };
  if (p.address || p.sub) out.address = String(p.address || p.sub).slice(0, 300);
  return out;
}
function places(b) {
  const d = load();
  const p = cleanPlace(b.place);
  switch (b.action) {
    case "set-home": if (!p) return { ok: false, error: "bad place" }; d.home = p; break;
    case "set-work": if (!p) return { ok: false, error: "bad place" }; d.work = p; break;
    case "clear-home": delete d.home; break;
    case "clear-work": delete d.work; break;
    case "add-fav": {
      if (!p) return { ok: false, error: "bad place" };
      const dup = d.favorites.find((f) => Math.abs(f.lat - p.lat) < 1e-5 && Math.abs(f.lon - p.lon) < 1e-5);
      if (!dup) d.favorites.unshift({ id: crypto.randomUUID().slice(0, 8), ...p });
      d.favorites = d.favorites.slice(0, 200);
      break;
    }
    case "remove-fav": d.favorites = d.favorites.filter((f) => f.id !== b.id); break;
    case "recent": {
      if (!p) return { ok: false, error: "bad place" };
      d.recents = d.recents.filter((r) => !(Math.abs(r.lat - p.lat) < 1e-5 && Math.abs(r.lon - p.lon) < 1e-5));
      d.recents.unshift({ ...p, sub: p.address, t: Date.now() });
      d.recents = d.recents.slice(0, 15);
      break;
    }
    case "remove-recent": d.recents = d.recents.filter((r) => r.t !== b.t); break;
    case "clear-recents": d.recents = []; break;
    default: return { ok: false, error: "unknown action" };
  }
  save();
  return { ok: true, home: d.home || null, work: d.work || null, favorites: d.favorites, recents: d.recents };
}

// ---- compass ---------------------------------------------------------------------------------------------------
let comp = null, compHeading = null, compAt = 0, compTimer = null;
function compassStart() {
  if (comp) return;
  let c;
  try { c = spawn("monitor-sensor", ["--compass"], { env: ENV, stdio: ["ignore", "pipe", "ignore"] }); } catch { return; }
  comp = c;
  let buf = "";
  c.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const m = /heading[^0-9-]*(-?[0-9.]+)/i.exec(line);
      if (m) { compHeading = ((Number(m[1]) % 360) + 360) % 360; compAt = Date.now(); }
    }
  });
  const done = () => { if (comp === c) { comp = null; compHeading = null; } };
  c.on("exit", done); c.on("error", done);
}
function compassPoll() {
  compassStart();
  clearTimeout(compTimer);
  compTimer = setTimeout(() => { if (comp) { comp.kill(); comp = null; compHeading = null; } }, 6000);
  compTimer.unref?.();
  return { ok: true, heading: compHeading != null && Date.now() - compAt < 5000 ? Math.round(compHeading) : null, at: compAt };
}

// ---- keep the screen on ------------------------------------------------------------------------------------------
let awake = null, awakeTimer = null;
function awakeSet(on) {
  clearTimeout(awakeTimer);
  if (!on) { if (awake) { awake.kill(); awake = null; } return; }
  if (!awake) {
    try {
      const c = spawn("systemd-inhibit", ["--what=idle", "--who=Maps", "--why=Navigation", "--mode=block", "sleep", "infinity"], { env: ENV, stdio: "ignore" });
      awake = c; c.on("exit", () => { if (awake === c) awake = null; }); c.on("error", () => { if (awake === c) awake = null; });
    } catch {}
  }
  awakeTimer = setTimeout(() => awakeSet(false), 90000);
  awakeTimer.unref?.();
}

function toClipboard(text) {
  return new Promise((resolve) => {
    const c = spawn("wl-copy", [], { env: ENV, detached: true, stdio: ["pipe", "ignore", "ignore"] });
    c.on("error", () => resolve(false));
    c.on("spawn", () => { c.stdin.end(text); resolve(true); });
    c.unref();
  });
}

// ---- HTTP ------------------------------------------------------------------------------------------------------
export async function serve(req, res, url) {
  const p = url.pathname, q = url.searchParams;
  if (req.method === "GET") {
    let t = /^\/api\/maps\/v\/(\d+)\/(\d+)\/(\d+)\.pbf$/.exec(p);
    if (t) { await serveVector(res, +t[1], +t[2], +t[3]); return true; }
    if (p === "/api/maps/style.json") {
      let s;
      try { s = buildStyle(q.get("dark") === "1"); } catch (e) { json(res, { ok: false, error: e.message }, 500); return true; }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(s));
      warmGlyphs(); dropOldTiles();
      return true;
    }
    if ((t = /^\/api\/maps\/fonts\/([^/]+)\/(\d+-\d+)\.pbf$/.exec(p))) { await serveFont(res, decodeURIComponent(t[1]), t[2]); return true; }
    if ((t = /^\/api\/maps\/sprite\/([\w@.]+)$/.exec(p))) { await serveSprite(res, t[1]); return true; }
    if ((t = /^\/api\/maps\/ne\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(p))) { await serveNE(res, +t[1], +t[2], +t[3]); return true; }
    if (p === "/api/maps/search") { json(res, await search(q.get("q"), num(q.get("lat")), num(q.get("lon")), q.get("suggest") === "1")); return true; }
    if (p === "/api/maps/reverse") { json(res, await reverse(num(q.get("lat")), num(q.get("lon")))); return true; }
    if (p === "/api/maps/route") {
      const ll = (s) => { const a = String(s || "").split(",").map(Number); return a.length === 2 && okLL(a[0], a[1]) ? a : null; };
      json(res, await route(ll(q.get("from")), ll(q.get("to")), q.get("mode"), ll(q.get("via"))));
      return true;
    }
    if (p === "/api/maps/places") { const d = load(); json(res, { ok: true, home: d.home || null, work: d.work || null, favorites: d.favorites, recents: d.recents }); return true; }
    if (p === "/api/maps/heading") { json(res, compassPoll()); return true; }
    return false;
  }
  if (req.method !== "POST") return false;
  if (!p.startsWith("/api/maps/")) return false;
  const b = await readBody(req);
  if (p === "/api/maps/places") { json(res, places(b)); return true; }
  if (p === "/api/maps/awake") {
    awakeSet(b.on === true);
    if (b.on === true && b.voice === true) import("./assistant.mjs").then((a) => a.ttsWarm()).catch(() => {});
    json(res, { ok: true });
    return true;
  }
  if (p === "/api/maps/say") {
    if (typeof b.text !== "string" || !b.text.trim()) { json(res, { ok: false, error: "text" }); return true; }
    let r;
    try { r = await (await import("./assistant.mjs")).announce(b.text); } catch (e) { r = { ok: false, error: e.message }; }
    json(res, r);
    return true;
  }
  if (p === "/api/maps/copy") { json(res, { ok: await toClipboard(String(b.text || "").slice(0, 2000)) }); return true; }
  return false;
}
