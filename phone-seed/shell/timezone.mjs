// Time zone (board task #24): Settings > Date & time and the first-boot setup (ui/settings-system.js, ui/setup.js).
// The zone is set by the root helper phone-setup (setup.mjs, op "timezone"); nothing here runs sudo.
//   current()            {zone, auto, offset, abbr, now}
//   list(q)              tzdata's zones (zone1970.tab: the ones a person picks, with their countries), filtered by q
//   guess()              the zone for where the phone is, or null: only with Location on (location.enabled()), from the
//                        country of the nearest town (placename.mjs) and the zone of that country whose main city is
//                        nearest (zone1970.tab coordinates). Offline. A country with one zone is exact; for the others
//                        (US, Canada, Russia, Brazil, Australia ...) the nearest zone city is right away from the
//                        borders, and the list is there for the rest.
//   setZone(z), setAuto(on) and checkAuto(): Auto applies a guess when the zone differs (at most once per 10 min).
import fs from "node:fs";
import * as setup from "./setup.mjs";
import * as location from "./location.mjs";
import { placeName } from "./placename.mjs";
import { settings, saveSettings, broadcast } from "./util.mjs";

const TAB = "/usr/share/zoneinfo/zone1970.tab";
let zones = null;

// "+DDMM[SS]+DDDMM[SS]" (ISO 6709) -> [lat, lon]
function coord(s) {
  const m = /^([+-])(\d{2})(\d{2})(\d{2})?([+-])(\d{3})(\d{2})(\d{2})?$/.exec(s);
  if (!m) return null;
  const v = (sg, d, mi, se) => (sg === "-" ? -1 : 1) * (Number(d) + Number(mi) / 60 + Number(se || 0) / 3600);
  return [v(m[1], m[2], m[3], m[4]), v(m[5], m[6], m[7], m[8])];
}

function load() {
  if (zones) return zones;
  zones = [];
  let text = "";
  try { text = fs.readFileSync(TAB, "utf8"); } catch { return zones; }
  for (const line of text.split("\n")) {
    if (!line || line[0] === "#") continue;
    const [cc, xy, zone, comment] = line.split("\t");
    const c = coord(xy || "");
    if (!zone || !c) continue;
    const parts = zone.split("/");
    zones.push({ zone, countries: cc.split(","), lat: c[0], lon: c[1], city: parts[parts.length - 1].replace(/_/g, " "),
      region: parts[0], comment: comment || "" });
  }
  zones.sort((a, b) => a.zone.localeCompare(b.zone));
  return zones;
}

// The offset and abbreviation of a zone now, as the phone's clock sees it.
function describe(zone, at = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" }).formatToParts(at);
    const abbr = (parts.find((p) => p.type === "timeZoneName") || {}).value || "";
    const off = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" }).formatToParts(at);
    const offset = ((off.find((p) => p.type === "timeZoneName") || {}).value || "GMT").replace("GMT", "UTC") || "UTC";
    return { abbr, offset: offset === "UTC" ? "UTC+00:00" : offset };
  } catch { return { abbr: "", offset: "" }; }
}

export function systemZone() {
  try { return fs.readlinkSync("/etc/localtime").replace(/^.*zoneinfo\//, ""); } catch { return "UTC"; }
}

export function current() {
  const zone = systemZone();
  return { ok: true, zone, auto: settings.timeZoneAuto === true, locationOn: location.enabled(), ...describe(zone), now: Date.now() };
}

export function list(q) {
  const s = String(q || "").trim().toLowerCase();
  const out = [];
  for (const z of load()) {
    if (s && !(z.zone.toLowerCase().includes(s) || z.city.toLowerCase().includes(s) || z.comment.toLowerCase().includes(s) ||
      z.countries.some((c) => c.toLowerCase() === s))) continue;
    out.push({ zone: z.zone, city: z.city, region: z.region, comment: z.comment, ...describe(z.zone) });
    if (out.length >= 80) break;
  }
  return out;
}

const km = (a, b) => {
  const r = Math.PI / 180, dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(h)));
};

// The zone for a position: the nearest zone city within the country the position is in (placename.mjs), else the
// nearest of all.
export function zoneAt(lat, lon) {
  const all = load();
  if (!all.length) return null;
  const pl = placeName(lat, lon);
  const cc = pl && pl.country;
  const pool = cc ? all.filter((z) => z.countries.includes(cc)) : [];
  let best = null, bd = Infinity;
  for (const z of pool.length ? pool : all) {
    const d = km([lat, lon], [z.lat, z.lon]);
    if (d < bd) { bd = d; best = z; }
  }
  return best ? { zone: best.zone, country: cc || "", place: pl ? pl.name : "", km: Math.round(bd) } : null;
}

// Where the phone is, only with Location on. cached: what location.mjs already knows (a fix, the last Wi-Fi or IP
// answer), no GPS start and no network request here; a town-level IP answer is enough for a time zone.
// fresh (the owner asked: Settings, setup): a Wi-Fi or IP position may be looked up, 3 s at most (waitMs: setup's
// Time zone step, which says it is looking, waits up to 10 s; #344); never the GPS.
export async function guess(fresh = false, waitMs = 3000) {
  if (!location.enabled()) return null;
  let pos = null;
  const ms = Math.min(10000, Math.max(1000, Number(waitMs) || 3000));
  try { pos = await location.here(fresh ? { maxWaitMs: ms } : { cached: true }); } catch { pos = null; }
  if (!pos || pos.lat == null) return null;
  const g = zoneAt(pos.lat, pos.lon);
  return g ? { ...g, source: pos.source } : null;
}

export async function setZone(zone, why) {
  const r = await setup.setTimeZone(zone);
  if (r.ok) {
    console.log(`time zone: ${zone} (${why || "owner"})`);
    process.env.TZ = zone;          // Node takes a new TZ at run time: this server's local times follow at once
    // The pages read the zone when they load (WebKit keeps it): the home page and the lock page reload (their "reload"
    // event, held by the home page while something runs); open web apps follow at their next load.
    broadcast({ type: "timezone", zone });
    broadcast({ type: "reload", path: "timezone" });
  }
  return r;
}

let lastAuto = 0;
export async function checkAuto(force = false) {
  if (settings.timeZoneAuto !== true) return null;
  if (!force && Date.now() - lastAuto < 600000) return null;
  lastAuto = Date.now();
  const g = await guess();
  if (!g || g.zone === systemZone()) return g;
  const r = await setZone(g.zone, "auto, " + (g.place || g.country));
  return r.ok ? g : null;
}

export async function setAuto(on) {
  settings.timeZoneAuto = !!on;
  saveSettings();
  return on ? checkAuto(true) : null;
}
