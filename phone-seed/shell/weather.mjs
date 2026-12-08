// Weather backend: Open-Meteo forecast, air quality and geocoding (no key); My Location from shell/location.mjs.
// Data is fetched in metric (C, km/h, mm, metres, hPa); the app converts for display.
// Saved places, the unit choice, "Use my current location" (useHere) and which alerts notify (notify) live in
// ~/.local/share/phone/weather.json.
// Severe weather alerts (board #80, parity C27): the US National Weather Service's active alerts for a point
// (api.weather.gov, no key; elsewhere it answers nothing and the app shows none). /api/weather carries `alerts`; every
// 15 minutes while the server runs, My Location (never starting the GPS) and the saved places are checked, and alerts
// become notifications under the calm rules of planAlerts() below (2026-11-25: one Coastal Flood Warning came twice and
// stayed on screen, because NWS re-issues an alert under a new id and every Severe one was critical).
// `alerts: false` in weather.json turns alerts off altogether (no NWS lookups, no cards, no notifications).

import path from "node:path";
import { STATE_DIR, readJSON, writeJSON } from "./util.mjs";
import * as location from "./location.mjs";
import * as perm from "./location-perm.mjs";
import { notify, rpc as notifRpc, state as notifState } from "./notifications.mjs";

const FILE = path.join(STATE_DIR, "weather.json");
const TTL = 15 * 60 * 1000;
const cache = new Map();          // "lat,lon" -> { at, data }

// notify: which kinds of alert make a notification (the app's settings). Defaults: warnings on, advisories off.
export const NOTIFY_DEFAULT = { severe: true, advisories: false };
const state = () => {
  const s = readJSON(FILE, {}), n = s.notify && typeof s.notify === "object" ? s.notify : {};
  return { units: s.units === "metric" ? "metric" : "us", places: Array.isArray(s.places) ? s.places : [], alerts: s.alerts !== false,
    useHere: s.useHere !== false,
    notify: { severe: typeof n.severe === "boolean" ? n.severe : NOTIFY_DEFAULT.severe,
      advisories: typeof n.advisories === "boolean" ? n.advisories : NOTIFY_DEFAULT.advisories } };
};
const save = (s) => writeJSON(FILE, s);
const get = async (u, ms = 10000) => {
  const r = await fetch(u, { signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`http ${r.status}`);
  return r.json();
};
const r2 = (n) => Math.round(Number(n) * 100) / 100;

// "My Location": the phone's own position (shell/location.mjs here(): fresh GPS fix, Wi-Fi position, last GPS
// fix, and the IP guess only as the last resort), named offline after the town it is in (shell/placename.mjs).
// locate: also refresh the GPS in the background (rate limited there; the app polls /api/location/here).
// app: who asks (location-perm.mjs): "weather" from the app (its answer may be "not allowed": {denied}),
// "system" for the status bar, lock screen and scripts (the Location switch only).
// ask: false never shows the permission sheet (the places list is read on every open; only the My Location page's own
// load may ask, so an unanswered sheet never holds the list up).
async function myLocation(locate = false, app = "system", ask = true) {
  const r = await location.hereFor(app, { locate, ask });
  if (!r.ok && r.code === "denied") return { denied: true, error: r.error };
  const h = r.ok ? r.here : null;   // Location off: no My Location (#132: it was the IP service's guess)
  if (!h) return null;
  return { name: h.name, region: h.region, lat: h.lat, lon: h.lon, source: h.source, approx: h.approx,
    accuracy_m: h.accuracy_m, locationOff: h.locationOff, locating: h.locating };
}

const HOURLY = "temperature_2m,apparent_temperature,weather_code,precipitation_probability,precipitation,wind_speed_10m,wind_direction_10m,wind_gusts_10m,relative_humidity_2m,dew_point_2m,uv_index,visibility,surface_pressure,is_day";
const CURRENT = "temperature_2m,apparent_temperature,weather_code,precipitation,wind_speed_10m,wind_direction_10m,wind_gusts_10m,relative_humidity_2m,surface_pressure,is_day,cloud_cover";
const DAILY = "weather_code,temperature_2m_max,temperature_2m_min,apparent_temperature_max,apparent_temperature_min,sunrise,sunset,uv_index_max,precipitation_sum,precipitation_probability_max,wind_speed_10m_max,wind_gusts_10m_max";

// quick (the voice assistant): do not wait for the air quality; it fills in the cached answer when it comes.
async function fetchForecast(lat, lon, ms = 10000, quick = false) {
  const q = `latitude=${lat}&longitude=${lon}&timezone=auto&forecast_days=10&forecast_hours=48&wind_speed_unit=kmh&minutely_15=precipitation&forecast_minutely_15=8&current=${CURRENT}&hourly=${HOURLY}&daily=${DAILY}`;
  const aqP = get(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}&timezone=auto&current=us_aqi,pm2_5,pm10`, Math.min(ms, 8000)).catch(() => null);
  const f = await get(`https://api.open-meteo.com/v1/forecast?${q}`, ms);
  // forecast_hours counts from the start of the current hour onward in the location's time zone.
  const data = { lat, lon, tz: f.timezone, offset: f.utc_offset_seconds, current: f.current, hourly: f.hourly, daily: f.daily, minutely: f.minutely_15 || null, aqi: null };
  if (quick) aqP.then((aq) => { if (aq?.current) data.aqi = aq.current; });
  else data.aqi = (await aqP)?.current || null;
  return data;
}

// ---- severe weather alerts (board #80) ----
const NWS = "https://api.weather.gov/alerts/active?point=";
const ALERT_TTL = 10 * 60 * 1000;
const alertCache = new Map();      // "lat,lon" -> {at, list}
const SEV = { Extreme: 4, Severe: 3, Moderate: 2, Minor: 1, Unknown: 0 };
const clip = (v, n) => String(v || "").replace(/\s+\n/g, "\n").trim().slice(0, n);
export function parseAlerts(j) {
  const out = [];
  for (const f of (j && Array.isArray(j.features) ? j.features : []).slice(0, 20)) {
    const a = f && f.properties;
    if (!a || !a.event) continue;
    if (a.status && a.status !== "Actual") continue;           // tests and exercises
    out.push({ id: String(a.id || f.id || a.event + a.onset).slice(0, 200), event: clip(a.event, 80), severity: SEV[a.severity] != null ? a.severity : "Unknown",
      urgency: clip(a.urgency, 20), headline: clip(a.headline, 300), description: clip(a.description, 3000), instruction: clip(a.instruction, 2000),
      area: clip(a.areaDesc, 300), sender: clip(a.senderName, 120), onset: a.onset || a.effective || null, ends: a.ends || a.expires || null });
  }
  return out.sort((x, y) => SEV[y.severity] - SEV[x.severity]);
}
const cachedAlerts = (lat, lon) => (alertCache.get(r2(lat).toFixed(2) + "," + r2(lon).toFixed(2)) || {}).list || [];
export async function alertsFor(lat, lon, ms = 6000) {
  const key = r2(lat).toFixed(2) + "," + r2(lon).toFixed(2), hit = alertCache.get(key);
  if (hit && Date.now() - hit.at < ALERT_TTL) return hit.list;
  let list = hit ? hit.list : [];
  try {
    // NWS asks every client for a User-Agent that names it; a generic one, never the owner's details.
    const r = await fetch(NWS + r2(lat).toFixed(4) + "," + r2(lon).toFixed(4), { signal: AbortSignal.timeout(ms), headers: { "User-Agent": "phone-weather/1 (personal phone)", Accept: "application/geo+json" } });
    list = r.ok ? parseAlerts(await r.json()) : r.status === 404 || r.status === 400 ? [] : list;     // 4xx: not a US point
  } catch { /* offline: keep what we had */ }
  alertCache.set(key, { at: Date.now(), list });
  return list;
}
// ---- alert notifications: the calm rules (2026-11-25) ----
// What was wrong: every alert id notified, and NWS gives each update and each segment of one warning its own id
// (…001.1, …001.2, …002.1), so one Coastal Flood Warning came twice in 13 minutes next to a High Surf Warning; every
// Severe one was critical, which is a banner that never times out (overlay.js) and gets through Do Not Disturb.
// The rules, in order (planAlerts below, a pure function; shell/test/wxalerts.test.mjs checks each one):
//  1. Kinds. Extreme and Severe alerts (warnings) are "severe", on by default. Moderate ones (advisories: wind, frost,
//     surf) are "advisories", off by default, and only for My Location. Minor and Unknown ones never notify (the app
//     still shows every alert as a card). Each kind has its switch in the app's settings (weather.json `notify`).
//  2. One event is one alert. Alerts at a place are grouped by event name, so an update or a second segment of the
//     same warning is the same alert. The same event from the same office at a second place in the same check (My
//     Location and a saved town nearby) is left to the first place.
//  3. Only something new makes a sound. An event alerts when it was not seen at that place in the last 6 hours and
//     did not alert in the last 12 (the cooldown, so a warning that lapses and is re-issued stays quiet), or when its
//     severity went up (an advisory became a warning). Anything else is a quiet update.
//  4. One notification per place (tag wx-<place>), replaced in place: its title is the worst event, its text lists
//     them all. When the list changes without anything new, it is updated silently, and only while it is still in the
//     notification list (one the owner dismissed stays dismissed). When the alerts end it is taken away.
//  5. At most one alerting notification per check; the others in the same check arrive silently.
//  6. Banners time out. Only life-threatening events (LIFE below, or Extreme and Immediate) are critical, the banner
//     that stays and breaks through Do Not Disturb, as phones do for emergency alerts. Other warnings are normal (a
//     5 s banner, held back by Do Not Disturb, its schedule and Focus, i.e. quiet hours), advisories low (the list only).
const SEEN = path.join(STATE_DIR, "weather-alerts.json");
const HOUR = 3600 * 1000;
export const ALERT_RULES = { gapMs: 6 * HOUR, coolMs: 12 * HOUR, keepMs: 48 * HOUR };
const LIFE = new Set(["tornado warning", "extreme wind warning", "flash flood warning", "tsunami warning", "storm surge warning",
  "evacuation immediate", "shelter in place warning", "civil danger warning", "hazardous materials warning", "nuclear power plant warning",
  "radiological hazard warning", "fire warning", "dust storm warning", "snow squall warning", "earthquake warning"]);
const kindOf = (a) => SEV[a.severity] >= 3 ? "severe" : SEV[a.severity] === 2 ? "advisories" : null;
const isLife = (a) => LIFE.has(String(a.event).toLowerCase()) || (a.severity === "Extreme" && a.urgency === "Immediate");
const untilText = (ends) => { if (!ends) return ""; const d = new Date(ends); return isNaN(d) ? "" : d.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }); };
// The alert in a line: NWS's "* WHAT...Coastal flooding expected." when it has one (the headline only repeats the
// event, the issue time and the office), else the headline.
function whatOf(a) {
  const m = /\*\s*WHAT\.\.\.([\s\S]*?)(?=\n\s*\*|\n\n|$)/.exec(a.description || "");
  const t = (m ? m[1] : a.headline || a.area || "").replace(/\s+/g, " ").trim();
  return t.length > 160 ? t.slice(0, 157) + "..." : t;
}

// ledger (weather-alerts.json): {v:2, ev:{"<place>|<event>": {sev, first, last, at}}, notes:{"<place>": {id, sig}}};
// the old file was an array of alert ids (oldIds: those count as already notified, so an update sends nothing).
// spots: [{id, name, here, alerts}] in check order, My Location first. opts: {notify:{severe, advisories}}.
// -> {ledger, posts:[{spot, tag, title, body, urgency, silent, sig, navigate}], closes:[{spot, tag}]}
export function planAlerts(ledger, spots, now = Date.now(), opts = {}) {
  const want = { ...NOTIFY_DEFAULT, ...(opts.notify || {}) };
  const L = { v: 2, ev: { ...(ledger && ledger.ev) }, notes: { ...(ledger && ledger.notes) } };
  const oldIds = new Set(Array.isArray(ledger) ? ledger : (ledger && ledger.oldIds) || []);
  const posts = [], closes = [], taken = new Set();
  let loud = false;
  for (const sp of spots) {
    // rule 1 and 2: the notifying kinds, one entry per event, the worst severity and the latest end of its copies
    const groups = new Map();
    for (const a of sp.alerts || []) {
      const k = kindOf(a);
      if (!k || !want[k] || (k === "advisories" && !sp.here)) continue;
      if (a.ends && Date.parse(a.ends) < now) continue;
      const ev = String(a.event).toLowerCase(), cross = ev + "|" + (a.sender || "");
      if (taken.has(cross) && !groups.has(ev)) continue;
      taken.add(cross);
      const g = groups.get(ev);
      if (!g) groups.set(ev, { ev, a, sev: SEV[a.severity], ends: a.ends, life: isLife(a), old: oldIds.has(a.id) });
      else {
        if (SEV[a.severity] > g.sev) { g.sev = SEV[a.severity]; g.a = a; }
        if (a.ends && (!g.ends || Date.parse(a.ends) > Date.parse(g.ends))) g.ends = a.ends;
        g.life = g.life || isLife(a); g.old = g.old && oldIds.has(a.id);
      }
    }
    const list = [...groups.values()].sort((x, y) => y.sev - x.sev || Number(y.life) - Number(x.life));
    const tag = "wx-" + sp.id, note = L.notes[sp.id];
    if (!list.length) { if (note) { closes.push({ spot: sp.id, tag }); delete L.notes[sp.id]; } continue; }
    // rule 3: does anything here deserve a sound?
    let fresh = false;
    for (const g of list) {
      const key = sp.id + "|" + g.ev, e = L.ev[key];
      const isNew = !e ? !g.old : (now - e.last > ALERT_RULES.gapMs && now - (e.at || 0) > ALERT_RULES.coolMs) || g.sev > e.sev;
      if (isNew) fresh = true;
      L.ev[key] = { sev: Math.max(g.sev, e && now - e.last <= ALERT_RULES.gapMs ? e.sev : 0), first: e ? e.first : now, last: now,
        at: isNew || (!e && g.old) ? now : e ? e.at : 0 };
    }
    // rule 4: one notification for the place
    const top = list[0], more = list.length - 1, where = sp.here ? "" : ", " + sp.name;
    const title = top.a.event + (more ? ` and ${more} more` : "") + where;
    const body = list.length === 1
      ? [whatOf(top.a), untilText(top.ends) && "Until " + untilText(top.ends)].filter(Boolean).join("\n")
      : list.map((g) => g.a.event + (untilText(g.ends) ? ", until " + untilText(g.ends) : "")).join("\n");
    const sig = list.map((g) => g.ev + ":" + g.sev + ":" + (g.ends || "")).join(";");
    if (!fresh && note && note.sig === sig) continue;            // nothing changed
    const silent = !fresh || loud;                                // rule 5
    if (!fresh && !note) {                                        // known alerts with no notification (dismissed, or sent before an upgrade)
      continue;
    }
    if (!silent) loud = true;
    const urgency = list.some((g) => g.life) ? "critical" : top.sev >= 3 ? "normal" : "low";   // rule 6
    posts.push({ spot: sp.id, tag, title, body, urgency: silent && urgency === "critical" ? "normal" : urgency, silent, sig, update: !fresh,
      navigate: { view: "app", app: "weather", link: "place=" + sp.id } });
  }
  for (const [k, e] of Object.entries(L.ev)) if (now - e.last > ALERT_RULES.keepMs) delete L.ev[k];
  return { ledger: L, posts, closes };
}

export async function checkAlerts() {
  const st = state();
  if (!st.alerts) return 0;
  const want = { ...st.notify };
  const spots = st.places.slice(0, 11).map((p) => ({ id: p.id, name: p.name, lat: p.lat, lon: p.lon }));
  // My Location only while Weather uses it and may (its own switch and its location permission, never asking here)
  if (st.useHere && perm.decide("weather").state === "allow") {
    const h = await myLocation(false).catch(() => null);
    if (h && !h.denied) spots.unshift({ id: "here", name: h.name || "My Location", lat: h.lat, lon: h.lon, here: true });
  }
  for (const sp of spots) sp.alerts = await alertsFor(sp.lat, sp.lon).catch(() => []);
  const old = readJSON(SEEN, null);
  const plan = planAlerts(old, spots, Date.now(), { notify: want });
  let sent = 0;
  for (const c of plan.closes) await notifRpc("close-tag", { tag: c.tag, app: "Weather" }).catch(() => {});
  for (const p of plan.posts) {
    const prev = plan.ledger.notes[p.spot];
    // a quiet update goes only to a notification still in the list
    if (p.update && prev && prev.id) { const g = await notifRpc("get", { id: prev.id }).catch(() => null); if (!g || !g.n || g.n.tag !== p.tag) { plan.ledger.notes[p.spot] = { ...prev, sig: p.sig }; continue; } }
    const r = await notify({ app: "Weather", desktopEntry: "phone-weather", icon: "/theme/icons/weather.png", title: p.title, body: p.body,
      urgency: p.urgency, silent: p.silent || undefined, tag: p.tag, thread: p.tag, navigate: p.navigate }).catch(() => null);
    plan.ledger.notes[p.spot] = { id: r && r.id ? r.id : prev && prev.id, sig: p.sig };
    if (!p.silent) sent++;
  }
  writeJSON(SEEN, plan.ledger);
  return sent;
}
setTimeout(() => checkAlerts().catch(() => {}), 90000).unref?.();
setInterval(() => checkAlerts().catch(() => {}), 15 * 60000).unref?.();

// The last answers on disk (weather-cache.json): a cold start shows one of these at once (under 3 hours old,
// marked refreshing) and fetches the new forecast in the background, so My Location appears in well under a second.
const DISK_FRESH = 3 * 3600 * 1000;
const refreshing = new Map();      // key -> promise
function diskHit(key) {
  const d = readJSON(path.join(STATE_DIR, "weather-cache.json"), {})[key];
  return d && d.data && Date.now() - d.at < DISK_FRESH ? d : null;
}
async function forecast(lat, lon, ms, quick = false, swr = false) {
  lat = r2(lat); lon = r2(lon);
  const key = `${lat},${lon}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return { ...hit.data, fetchedAt: hit.at, stale: false };
  if (swr && !hit) {
    const d = diskHit(key);
    if (d) {
      cache.set(key, { at: d.at, data: d.data, saved: true });
      if (!refreshing.has(key)) refreshing.set(key, fetchFresh(lat, lon, ms, quick, key).finally(() => refreshing.delete(key)));
      return { ...d.data, fetchedAt: d.at, stale: false, refreshing: true };
    }
  }
  if (swr && hit) {   // older than the TTL: show it, refresh behind it
    if (!refreshing.has(key)) refreshing.set(key, fetchFresh(lat, lon, ms, quick, key).finally(() => refreshing.delete(key)));
    return { ...hit.data, fetchedAt: hit.at, stale: false, refreshing: true };
  }
  return fetchFresh(lat, lon, ms, quick, key);
}
async function fetchFresh(lat, lon, ms, quick, key) {
  const hit = cache.get(key);
  try {
    const data = await fetchForecast(lat, lon, ms, quick);
    cache.set(key, { at: Date.now(), data });
    if (cache.size > 30) cache.delete(cache.keys().next().value);
    return { ...data, fetchedAt: Date.now(), stale: false };
  } catch (e) {
    if (hit) return { ...hit.data, fetchedAt: hit.at, stale: true };
    const disk = readJSON(path.join(STATE_DIR, "weather-cache.json"), {})[key];
    if (disk) return { ...disk.data, fetchedAt: disk.at, stale: true };
    return { error: "offline", message: e.message };
  } finally {
    // Keep the last answers on disk so the app has something to show after a reboot offline.
    const c = cache.get(key);
    if (c && !c.saved) {
      c.saved = true;
      const f = path.join(STATE_DIR, "weather-cache.json");
      const all = readJSON(f, {}); all[key] = { at: c.at, data: c.data };
      for (const k of Object.keys(all).slice(0, -12)) delete all[k];
      try { writeJSON(f, all); } catch {}
    }
  }
}

async function search(q) {
  q = String(q || "").trim();
  if (q.length < 2) return { results: [] };
  try {
    const j = await get(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=8&language=en&format=json`, 8000);
    return { results: (j.results || []).map((r) => ({ name: r.name, region: [r.admin1, r.country_code].filter(Boolean).join(", "), lat: r2(r.latitude), lon: r2(r.longitude) })) };
  } catch (e) { return { results: [], error: "offline" }; }
}

// ---- voice assistant (shell/assistant.mjs): "weather in san francisco california tomorrow" ----
// Speech to text gives "san francisco california": Open-Meteo's geocoder matches place names only, so a
// trailing state or country is tried as a filter on the results of the shorter name. Three lookups run at
// once (the whole phrase, without the last word, without the last two); the best match wins. Answers are
// kept for an hour.
const ALIAS = { usa: "united states", us: "united states", america: "united states", "united states of america": "united states",
  uk: "united kingdom", britain: "united kingdom", "great britain": "united kingdom", dc: "district of columbia", "d.c.": "district of columbia" };
const geoMemo = new Map();
async function geoRaw(name, ms) {
  const j = await get(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=20&language=en&format=json`, ms);
  return j.results || [];
}
export async function geocode(q, ms = 4000) {
  q = String(q || "").toLowerCase().replace(/[^a-z0-9 .'-]/g, " ").replace(/\s+/g, " ").trim();
  if (q.length < 2) return { error: "not found" };
  const memo = geoMemo.get(q);
  if (memo && Date.now() - memo.at < 3600 * 1000) return memo.v;
  const words = q.split(" ");
  const tries = [{ name: q, qual: null }];
  for (const k of [1, 2]) if (words.length > k) tries.push({ name: words.slice(0, -k).join(" "), qual: words.slice(-k).join(" ") });
  const got = await Promise.all(tries.map((t) => geoRaw(t.name, ms).then((r) => r, () => null)));
  if (got.every((r) => r === null)) return { error: "offline" };
  const norm = (x) => String(x || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const fits = (r, qual) => { const want = ALIAS[qual] || qual; return [r.admin1, r.admin2, r.country].some((x) => norm(x) === want) || norm(r.country_code) === want; };
  let pick = null;
  for (let i = 1; i < tries.length && !pick; i++) pick = (got[i] || []).find((r) => fits(r, tries[i].qual)) || null;
  if (!pick) pick = (got[0] || [])[0] || null;
  const v = pick ? { name: pick.name, region: pick.admin1 || "", country: pick.country || "", lat: r2(pick.latitude), lon: r2(pick.longitude),
    // what is said: "San Francisco, California" in the US, "Paris, France" elsewhere
    label: pick.country_code === "US" ? (pick.admin1 && pick.admin1 !== pick.name && pick.admin1 !== "District of Columbia" ? `${pick.name}, ${pick.admin1}` : pick.name)
      : pick.country && pick.country !== pick.name ? `${pick.name}, ${pick.country}` : pick.name }
    : { error: "not found" };
  geoMemo.set(q, { at: Date.now(), v });
  if (geoMemo.size > 100) geoMemo.delete(geoMemo.keys().next().value);
  return v;
}

// The forecast a spoken answer needs, fast: a named place is looked up; without one it is My Location
// from what is already known (the Wi-Fi lookup gets maxWaitMs, the GPS is never started), else the first
// saved place. -> {name, label, region, units, here, current, daily, hourly, offset, ...} or {error, units}
// with error "not found" (the place), "offline" or "no location".
export async function voiceWeather({ place = null, maxWaitMs = 1500, ms = 5000 } = {}) {
  const s = state();
  let loc = null;
  if (place) {
    const g = await geocode(place, Math.min(ms, 4000));
    if (g.error) return { error: g.error, units: s.units, place };
    loc = g;
  } else {
    const h = await location.here({ maxWaitMs });
    if (h) loc = { name: h.name, label: h.name === "My Location" ? "" : h.name, region: h.region, lat: h.lat, lon: h.lon, here: true };
    else if (s.places[0]) loc = { ...s.places[0], label: s.places[0].name };
    else return { error: "no location", units: s.units };
  }
  const f = await forecast(loc.lat, loc.lon, ms, true);
  if (f.error) return { error: f.error, units: s.units };
  return { ...f, name: loc.name, label: loc.label ?? loc.name, region: loc.region || "", units: s.units, here: !!loc.here };
}

// url: URL object, method, body: parsed JSON. Returns undefined when the path is not ours.
export async function handle(url, method, body, req) {
  const p = url.pathname;
  const app = req ? location.appFromReq(req) : "system";
  if (p === "/api/weather/search") return search(url.searchParams.get("q"));
  if (p === "/api/weather/places") {
    const s = state();
    if (method === "POST") {
      if (body.units === "us" || body.units === "metric") s.units = body.units;
      if (typeof body.alerts === "boolean") s.alerts = body.alerts;
      if (typeof body.useHere === "boolean") s.useHere = body.useHere;
      if (body.notify && typeof body.notify === "object")
        for (const k of Object.keys(NOTIFY_DEFAULT)) if (typeof body.notify[k] === "boolean") s.notify[k] = body.notify[k];
      const pl = body.add;
      if (pl && Number.isFinite(+pl.lat) && Number.isFinite(+pl.lon) && pl.name) {
        const lat = r2(pl.lat), lon = r2(pl.lon);
        if (!s.places.some((x) => x.lat === lat && x.lon === lon) && s.places.length < 20)
          s.places.push({ id: `${lat},${lon}`, name: String(pl.name).slice(0, 60), region: String(pl.region || "").slice(0, 60), lat, lon });
      }
      if (typeof body.remove === "string") s.places = s.places.filter((x) => x.id !== body.remove);
      if (Array.isArray(body.order)) s.places.sort((a, b) => body.order.indexOf(a.id) - body.order.indexOf(b.id));
      save(s);
    }
    // loc: what the app needs for "Use my current location" without asking anything: the Location switch and Weather's
    // answer (allow, deny, or ask: not decided yet). here: null while useHere is off; never asks (the page's load does).
    const access = perm.decide(app === "system" ? "weather" : app).state;
    const here = s.useHere && location.enabled() && access === "allow" ? await myLocation(url.searchParams.get("locate") === "1", app, false) : null;
    return { units: s.units, alerts: s.alerts, notify: s.notify, useHere: s.useHere, loc: { enabled: location.enabled(), access },
      places: s.places, here };
  }
  if (p === "/api/weather") {
    let { searchParams: sp } = url, lat = sp.get("lat"), lon = sp.get("lon"), name, region = "", here = null;
    const city = sp.get("city");
    if (city) { const pl = state().places.find((x) => x.id === city); if (pl) ({ lat, lon, name, region } = pl); }
    if (lat == null || lon == null || !Number.isFinite(+lat) || !Number.isFinite(+lon)) {
      here = await myLocation(sp.get("locate") === "1", app);
      if (!here) return { error: location.enabled() ? "no location" : "location off" };
      if (here.denied) return { error: "denied", message: here.error, here };
      ({ lat, lon, name, region } = here);
    }
    // alerts: what is cached, or a fresh answer if it comes within 0.8 s (the fetch goes on and fills the cache)
    const quickAlerts = () => Promise.race([alertsFor(+lat, +lon, 6000).catch(() => []), new Promise((ok) => setTimeout(() => ok(cachedAlerts(+lat, +lon)), 800))]);
    const [fc, alerts] = await Promise.all([forecast(+lat, +lon, undefined, false, true), state().alerts ? quickAlerts() : []]);
    return { name: name || sp.get("name") || "", region, here, ...fc, alerts };
  }
  return undefined;
}

// Status bar and lock screen weather (server.mjs): {temp, unit, text} at My Location in the Weather app's
// units. Never starts the GPS; uses the forecast cache.
// The same words as the Weather app (apps/weather/app.js cond) and the home widget (device.mjs condition), sentence case.
const WMO = [[[0], "Clear"], [[1], "Mostly clear"], [[2], "Partly cloudy"], [[3], "Overcast"], [[45, 48], "Fog"], [[51, 53, 55], "Drizzle"],
  [[56, 57, 66, 67], "Freezing rain"], [[61, 63, 80, 81], "Rain"], [[65, 82], "Heavy rain"], [[75, 86], "Heavy snow"], [[71, 73, 77, 85], "Snow"], [[95, 96, 99], "Thunderstorm"]];
export async function nowTemp() {
  // Location off: the first saved place, as the voice weather does; nothing when there is none
  const h = (await myLocation(false)) || (!location.enabled() && state().places[0]) || null;
  if (!h) return null;
  const f = await forecast(h.lat, h.lon);
  const c = f && f.current;
  if (!c) return null;
  const us = state().units === "us";
  return { temp: Math.round(us ? c.temperature_2m * 9 / 5 + 32 : c.temperature_2m), unit: us ? "F" : "C",
    text: (WMO.find((x) => x[0].includes(c.weather_code)) || [0, ""])[1], place: h.name,
    code: c.weather_code ?? null, isDay: c.is_day == null ? null : !!c.is_day };   // the status bar's glyph (#147)
}
