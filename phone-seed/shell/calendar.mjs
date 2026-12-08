// Calendar (ui lane, board #65, issue #980; docs/APPS.md "Calendar app"): the phone's own calendars and events,
// subscriptions to .ics links (the read-only "secret address" Google, iCloud and Outlook give out, webcal:// too),
// .ics import, and reminders that wake a suspended phone.
//   GET  /api/calendar/calendars                  -> {ok, calendars:[{id, name, color, visible, kind:"local"|"sub", url?, fetchedAt?, error?}]}
//   POST /api/calendar/calendars {action:"add"|"update"|"delete", id?, name?, color?, visible?, url?}
//   GET  /api/calendar/events?from=ms&to=ms       -> {ok, events:[{id, occ, cal, color, title, allDay, start, end, location, notes, repeat, reminder, readonly}]}
//        occurrences inside the range: timed events in ms, all-day ones as "YYYY-MM-DD" (end exclusive)
//   POST /api/calendar/event {id?, cal, title, allDay, start, end, repeat, reminder, location, notes} -> {ok, event}
//   POST /api/calendar/event/delete {id}
//   POST /api/calendar/refresh                    fetches every subscription now
//   POST /api/calendar/import {path}              an .ics file under the home folder, into a new local calendar
//   POST /api/calendar/due {ids}                  (phone-alarmd) reminders that are due: their notifications
// Storage: ~/.local/share/phone/calendar.json (calendars, local events), calendar-subs/<id>.json (parsed subscriptions).
// Reminders: the next ones (3 days, 40 at most) go to wakeups.json (through wakeups.mjs), which phone-alarmd arms on its RTC alarm clock
// (it wakes a suspended phone and posts /api/calendar/due); a timer here covers an awake phone. Subscriptions are
// fetched when the app asks for calendars more than an hour after the last fetch, and every 6 hours; a feed that
// fails waits longer each time (5 minutes, doubling, at most 6 hours). Feeds come from the internet only, 8 MB at most
// (shell/safefetch.mjs: no loopback, private or link-local addresses, also after a redirect). The API shows a feed's
// link cut to its host (the full link is a secret: Google's and iCloud's give read access to anyone holding them).
// Changes are refused while the phone is locked (shell/lockstate.mjs); /due is not (phone-alarmd calls it then).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { STATE_DIR, HOME, readJSON, broadcast, writeFileAtomic } from "./util.mjs";
import { safeFetch } from "./safefetch.mjs";
import { lockRefusal } from "./lockstate.mjs";
import { notify } from "./notifications.mjs";
import * as wakeups from "./wakeups.mjs";
import { rawStore } from "./rawstore.mjs";
import { time as fmtTime } from "./timefmt.mjs";   // 12 or 24-hour (#150)

const FILE = path.join(STATE_DIR, "calendar.json");
const SUBS = path.join(STATE_DIR, "calendar-subs");
const NOTIFIED = path.join(STATE_DIR, "calendar-notified.json");
const COLORS = ["#0A84FF", "#FF9F0A", "#30D158", "#FF375F", "#BF5AF2", "#64D2FF", "#FFD60A", "#AC8E68"];
const REPEATS = ["none", "daily", "weekdays", "weekly", "monthly", "yearly"];
const DAY = 86400000;
const MAX_FEED = 8 << 20, MAX_EVENTS = 5000;
// a whole file or the old one, never half (a full disk, a crash mid-write; flushed before the rename, #132); no indent (#133)
const writeJSON = (f, v) => writeFileAtomic(f, JSON.stringify(v));
// the servers' copies of account events, one side file per calendar (rawstore.mjs, #133 item 11)
const raws = rawStore(path.join(STATE_DIR, "calendar-raw"), (e) => e.cal);

const newId = () => crypto.randomBytes(6).toString("hex");
function load() {
  const d = readJSON(FILE, {});
  const cals = Array.isArray(d.calendars) && d.calendars.length ? d.calendars : [{ id: "personal", name: "Personal", color: COLORS[0], visible: true, kind: "local" }];
  return { v: +d.v || 0, calendars: cals, events: Array.isArray(d.events) ? d.events : [], gone: Array.isArray(d.gone) ? d.gone : [] };
}
let db = load();
// the old layout (copies inline): keep that file once, then the next save moves them out
if (raws.fill(db.events) && !fs.existsSync(FILE + ".before-raw-split")) { try { fs.copyFileSync(FILE, FILE + ".before-raw-split"); } catch { /* none to keep */ } }
// Account events stored before #134 have no zone and their changed times mixed into the EXDATEs: read them again from
// the server's copy (once; db.v 2). Subscriptions are parsed again at their next fetch.
function migrate() {
  if (db.v >= 2) return;
  for (const e of db.events) {
    if (e.part || !e.sync || !e.sync.raw) continue;
    try {
      const m = parseIcs(e.sync.raw).find((x) => x.recur == null);
      if (!m) continue;
      e.ex = m.ex;
      if (m.over) e.over = m.over; else delete e.over;
      if (m.tz && e.start === m.start) e.tz = m.tz;     // only while the time is still the server's
    } catch { /* keep it as it was */ }
  }
  db.v = 2;
  save();
}
const save = () => { try { fs.mkdirSync(STATE_DIR, { recursive: true }); raws.save(db.events, (events) => writeJSON(FILE, { ...db, events })); } catch (e) { console.log("calendar: save failed: " + e.message); } };
const subEvents = new Map();      // calendar id -> parsed events
function loadSub(id) { if (!subEvents.has(id)) subEvents.set(id, readJSON(path.join(SUBS, id + ".json"), [])); return subEvents.get(id); }

// ---- dates ----
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
const dayStart = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d).getTime(); };
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WIN_TZ = { "Pacific Standard Time": "America/Los_Angeles", "Mountain Standard Time": "America/Denver", "Central Standard Time": "America/Chicago",
  "Eastern Standard Time": "America/New_York", "GMT Standard Time": "Europe/London", "W. Europe Standard Time": "Europe/Berlin", "Romance Standard Time": "Europe/Paris",
  "Central Europe Standard Time": "Europe/Budapest", "Tokyo Standard Time": "Asia/Tokyo", "AUS Eastern Standard Time": "Australia/Sydney", "India Standard Time": "Asia/Kolkata" };
const tzFormats = new Map();     // one formatter per zone: making one costs far more than using it
function tzOffset(ms, tz) {      // ms of the zone's wall clock minus UTC at the instant ms
  let f = tzFormats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    if (tzFormats.size < 200) tzFormats.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}
function zoned(y, mo, d, h, mi, s, tz) {
  tz = WIN_TZ[tz] || tz;
  try {
    const guess = Date.UTC(y, mo - 1, d, h, mi, s);
    let t = guess - tzOffset(guess, tz);
    t = guess - tzOffset(t, tz);
    return t;
  } catch { return new Date(y, mo - 1, d, h, mi, s).getTime(); }     // unknown zone: the phone's own
}
// A TZID as a zone this phone knows (IANA, a Windows name, or a prefixed one such as
// "/mozilla.org/20050126_1/America/New_York"), or "" for the phone's own zone.
const zoneOk = (z) => { try { new Intl.DateTimeFormat("en-US", { timeZone: z }); return true; } catch { return false; } };
export function zoneOf(name) {
  if (!name) return "";
  const z = WIN_TZ[name] || name;
  if (zoneOk(z)) return z;
  const m = /([A-Za-z]+\/[A-Za-z_+-]+(?:\/[A-Za-z_+-]+)?)$/.exec(z);
  return m && zoneOk(m[1]) ? m[1] : "";
}
// An iCalendar date or date-time: {allDay:"YYYY-MM-DD"} or {ms, tz}. tz (#134): "UTC" for a Z time, the zone of its
// TZID, "" (the phone's own) for a floating time or a zone the phone does not know.
function icsDate(v, params) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(String(v).trim());
  if (!m) return null;
  if (!m[4] || /VALUE=DATE(?!-)/.test(params || "")) return { allDay: m[1] + "-" + m[2] + "-" + m[3] };
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number);
  if (m[7]) return { ms: Date.UTC(y, mo - 1, d, h, mi, s), tz: "UTC" };
  const tz = /TZID=([^;:]+)/.exec(params || ""), zone = tz ? zoneOf(tz[1].replace(/^"|"$/g, "")) : "";
  return { ms: zone ? zoned(y, mo, d, h, mi, s, zone) : new Date(y, mo - 1, d, h, mi, s).getTime(), tz: zone };
}

// ---- iCalendar parsing (VEVENT: summary, times, location, description, RRULE, EXDATE) ----
const unesc = (s) => s.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");
export function parseIcs(text) {
  const lines = String(text).replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/);
  const out = [];
  let ev = null, inner = null;     // inner: a component inside the event (VALARM): only its TRIGGER is read
  const durMs = (v) => { const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v); return m ? (m[1] === "-" ? -1 : 1) * (((+m[2] || 0) * 7 * DAY) + ((+m[3] || 0) * DAY) + ((+m[4] || 0) * 3600000) + ((+m[5] || 0) * 60000) + ((+m[6] || 0) * 1000)) : null; };
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") { ev = { ex: [] }; inner = null; continue; }
    if (ev && inner) {
      if (line.toUpperCase() === "END:" + inner) inner = null;
      else if (inner === "VALARM" && ev.alarm == null && /^TRIGGER[;:]/i.test(line) && !/VALUE=DATE-TIME|RELATED=END/i.test(line.slice(0, line.indexOf(":")))) {
        const d = durMs(line.slice(line.indexOf(":") + 1).trim());
        if (d != null && d <= 0) ev.alarm = Math.round(-d / 60000);
      }
      continue;
    }
    if (ev && /^BEGIN:/i.test(line)) { inner = line.slice(6).trim().toUpperCase(); continue; }
    if (line === "END:VEVENT") {
      if (ev && ev.start) {
        const e = { id: ev.uid || newId(), title: ev.summary || "Event", location: ev.location || "", notes: ev.description || "", ex: ev.ex };
        if (ev.start.allDay) { e.allDay = true; e.start = ev.start.allDay; e.end = ev.end && ev.end.allDay ? ev.end.allDay : ymd(new Date(dayStart(ev.start.allDay) + DAY + 3600000)); }
        else {
          e.allDay = false; e.start = ev.start.ms; e.end = ev.end && ev.end.ms ? ev.end.ms : ev.dur ? ev.start.ms + ev.dur : ev.start.ms + 3600000;
          if (ev.start.tz) e.tz = ev.start.tz;      // repeats step in this zone's wall clock (#134)
        }
        if (ev.rrule) e.rrule = ev.rrule;
        if (ev.alarm != null) e.alarm = ev.alarm;
        if (ev.uid) e.uid = ev.uid;
        if (ev.recur) { e.recur = ev.recur.ms ?? ev.recur.allDay; e.id = (ev.uid || e.id) + "@" + e.recur; }
        if (ev.status === "CANCELLED" && e.recur != null) e.cancelled = true;   // one cancelled time of a series: the master skips it
        if ((ev.status !== "CANCELLED" || e.cancelled) && out.length < MAX_EVENTS) out.push(e);
      }
      ev = null; continue;
    }
    if (!ev) continue;
    const i = line.indexOf(":");
    if (i < 0) continue;
    const head = line.slice(0, i), val = line.slice(i + 1), [name, ...ps] = head.split(";"), params = ps.join(";");
    switch (name.toUpperCase()) {
      case "UID": ev.uid = val.slice(0, 120); break;
      case "SUMMARY": ev.summary = unesc(val).slice(0, 300); break;
      case "LOCATION": ev.location = unesc(val).slice(0, 300); break;
      case "DESCRIPTION": ev.description = unesc(val).slice(0, 2000); break;
      case "STATUS": ev.status = val.toUpperCase(); break;
      case "DTSTART": ev.start = icsDate(val, params); break;
      case "DTEND": ev.end = icsDate(val, params); break;
      case "DURATION": { const m = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(val); if (m) ev.dur = ((+m[1] || 0) * 7 * DAY) + ((+m[2] || 0) * DAY) + ((+m[3] || 0) * 3600000) + ((+m[4] || 0) * 60000) + ((+m[5] || 0) * 1000); break; }
      case "RRULE": ev.rrule = Object.fromEntries(val.split(";").map((kv) => kv.split("="))); break;
      case "EXDATE": for (const v of val.split(",")) { const d = icsDate(v, params); if (d) ev.ex.push(d.ms ?? d.allDay); } break;
      case "RECURRENCE-ID": ev.recur = icsDate(val, params); break;
    }
  }
  // A changed time of a repeating event (RECURRENCE-ID) replaces that time of its series: the series skips it. Kept
  // apart from the EXDATEs (over), so a rewrite of the series' EXDATE lines never cancels a changed time (#148).
  for (const o of out) if (o.recur != null && o.uid) { const m = out.find((x) => x.uid === o.uid && x.recur == null); if (m) (m.over ||= []).push(o.recur); }
  return out.filter((o) => !o.cancelled);
}

// ---- iCalendar writing (account sync: shell/accounts.mjs) ----
// toIcs(e, raw): the event as an iCalendar object. With `raw` (the copy last fetched from the server) only what changed
// is rewritten, in the main VEVENT: everything this phone does not edit (attendees, organizer, a time zone, changed
// times of a series, extra alarms when the reminder did not change) stays as the server had it.
const tEsc = (s) => String(s || "").replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
export function foldLine(l) {
  const out = [];
  let cur = "", n = 0;
  for (const ch of l) {
    const b = Buffer.byteLength(ch);
    if (n + b > (out.length ? 74 : 75)) { out.push(cur); cur = ""; n = 0; }
    cur += ch; n += b;
  }
  out.push(cur);
  return out.join("\r\n ");
}
const icsStamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
const icsDay = (d) => d.replace(/-/g, "");
const localZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch { return ""; } };
const wall = (ms) => { const d = new Date(ms); return "" + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + "T" + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()); };
const RRULES = { daily: "FREQ=DAILY", weekdays: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", weekly: "FREQ=WEEKLY", monthly: "FREQ=MONTHLY", yearly: "FREQ=YEARLY" };
const rruleText = (r) => Object.entries(r).filter(([k, v]) => k && v != null).map(([k, v]) => k + "=" + v).join(";");
// a simple RRULE as one of the editor's names, else "custom"
export function repeatOf(rr) {
  if (!rr || !rr.FREQ) return "none";
  const keys = Object.keys(rr).filter((k) => k !== "WKST" && !(k === "INTERVAL" && rr[k] === "1"));
  for (const [name, text] of Object.entries(RRULES)) {
    const want = Object.fromEntries(text.split(";").map((kv) => kv.split("=")));
    if (keys.length === Object.keys(want).length && keys.every((k) => want[k] === rr[k])) return name;
  }
  return "custom";
}
function timeLines(e) {
  if (e.allDay) return ["DTSTART;VALUE=DATE:" + icsDay(e.start), "DTEND;VALUE=DATE:" + icsDay(e.end)];
  const tz = localZone();
  // a repeating event keeps its wall-clock time across daylight saving: in the phone's zone; a single one in UTC
  if (tz && tz !== "UTC" && (e.rrule || (e.repeat && e.repeat !== "none"))) return ["DTSTART;TZID=" + tz + ":" + wall(e.start), "DTEND;TZID=" + tz + ":" + wall(e.end)];
  return ["DTSTART:" + icsStamp(e.start), "DTEND:" + icsStamp(e.end)];
}
// The series' cancelled dates, written with its times (a moved series moves them too, #148): in the zone timeLines uses.
function exLines(e) {
  const ex = (e.ex || []).filter((x) => (e.allDay ? typeof x === "string" && DATE_RE.test(x) : typeof x === "number" && Number.isFinite(x)));
  if (!ex.length || !ruleOf(e)) return [];
  if (e.allDay) return ["EXDATE;VALUE=DATE:" + ex.map(icsDay).join(",")];
  const tz = localZone();
  return tz && tz !== "UTC" ? ["EXDATE;TZID=" + tz + ":" + ex.map(wall).join(",")] : ["EXDATE:" + ex.map(icsStamp).join(",")];
}
const alarmLines = (min) => ["BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Reminder", "TRIGGER:" + (min ? "-PT" + min + "M" : "PT0S"), "END:VALARM"];
const ruleOf = (e) => (e.repeat === "custom" ? e.rrule || null : e.repeat && e.repeat !== "none" ? Object.fromEntries(RRULES[e.repeat].split(";").map((kv) => kv.split("="))) : null);
export function toIcs(e, raw) {
  const now = icsStamp(Date.now());
  const fields = (only) => {
    const L = [];
    const want = (g) => !only || only.has(g);
    if (want("title")) L.push("SUMMARY:" + tEsc(e.title));
    if (want("location") && e.location) L.push("LOCATION:" + tEsc(e.location));
    if (want("notes") && e.notes) L.push("DESCRIPTION:" + tEsc(e.notes));
    if (want("time")) L.push(...timeLines(e), ...exLines(e));
    if (want("repeat")) { const r = ruleOf(e); if (r) L.push("RRULE:" + rruleText(r)); }
    if (want("reminder") && e.reminder != null) L.push(...alarmLines(e.reminder));
    return L;
  };
  const old = raw ? parseIcs(raw).find((x) => x.recur == null) : null;
  if (!raw || !old) {
    const uid = (e.sync && e.sync.uid) || e.uid || crypto.randomUUID();
    return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//OnePlus 10T phone//Calendar//EN", "BEGIN:VEVENT", "UID:" + uid, "DTSTAMP:" + now,
      ...fields(null), "END:VEVENT", "END:VCALENDAR"].map(foldLine).join("\r\n") + "\r\n";
  }
  // what changed against the server's copy
  const ch = new Set();
  if ((old.title || "") !== (e.title || "")) ch.add("title");
  if ((old.location || "") !== (e.location || "")) ch.add("location");
  if ((old.notes || "").replace(/\r/g, "") !== (e.notes || "").replace(/\r/g, "")) ch.add("notes");
  if (!!old.allDay !== !!e.allDay || old.start !== e.start || old.end !== e.end) ch.add("time");
  const oldRule = old.rrule ? rruleText(old.rrule) : "", newRule = ruleOf(e) ? rruleText(ruleOf(e)) : "";
  if (oldRule !== newRule) { ch.add("repeat"); ch.add("time"); }     // a repeat keeps its time in the zone: rewrite both
  if ((old.alarm ?? null) !== (e.reminder ?? null)) ch.add("reminder");
  const PROP = { SUMMARY: "title", LOCATION: "location", DESCRIPTION: "notes", DTSTART: "time", DTEND: "time", DURATION: "time", EXDATE: "time", RRULE: "repeat" };
  const lines = String(raw).replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/).filter((l) => l !== "");
  const out = [];
  let inMain = false, depth = 0, skip = false, isMain = false, block = [];
  for (const l of lines) {
    const up = l.toUpperCase();
    if (!inMain && up === "BEGIN:VEVENT") { inMain = true; depth = 0; block = [l]; isMain = true; continue; }
    if (inMain) {
      if (depth === 0 && /^RECURRENCE-ID[;:]/.test(up)) isMain = false;
      if (up === "END:VEVENT" && depth === 0) {
        inMain = false;
        if (!isMain) { out.push(...block, l); continue; }
        const kept = [];
        let d = 0, drop = false;
        for (const x of block.slice(1)) {
          const u = x.toUpperCase();
          if (/^BEGIN:/.test(u)) { d++; if (d === 1 && u === "BEGIN:VALARM" && ch.has("reminder")) drop = true; }
          const name = u.split(/[;:]/)[0];
          const gone = drop || (d === 0 && (ch.has(PROP[name]) || name === "DTSTAMP" || name === "LAST-MODIFIED" || (name === "SEQUENCE" && ch.has("time"))));
          if (!gone) kept.push(x);
          if (/^END:/.test(u)) { if (d === 1) drop = false; d--; }
        }
        const seq = (block.find((x) => /^SEQUENCE:/i.test(x)) || "SEQUENCE:0").split(":")[1];
        out.push(block[0], ...kept, "DTSTAMP:" + now, "LAST-MODIFIED:" + now, ...(ch.has("time") ? ["SEQUENCE:" + ((+seq || 0) + 1)] : []), ...fields(ch), l);
        continue;
      }
      if (/^BEGIN:/.test(up)) depth++;
      else if (/^END:/.test(up)) depth--;
      block.push(l);
      continue;
    }
    out.push(l);
  }
  return out.map(foldLine).join("\r\n") + "\r\n";
}

// ---- occurrences ----
// RRULE expansion (#134). Each period of the rule (a day, week, month or year, INTERVAL apart) gives a set of dates:
// BYMONTH, BYMONTHDAY (negative from the month's end), BYDAY with or without an ordinal (2TU, -1FR: within the month,
// or within the year for a yearly rule without BYMONTH), BYYEARDAY, then BYSETPOS picks from the set. Dates are civil
// day numbers (days since 1970-01-01), so the arithmetic has no clock changes in it; each date gets the series' wall
// time in the series' own zone (its TZID; the phone's zone when it has none), so a 9:00 London meeting stays at 9:00
// London through both countries' daylight saving changes, and EXDATEs given in any zone match.
const DAYCODE = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const dnum = (y, mo, d) => Math.round(Date.UTC(y, mo - 1, d) / DAY);
const civil = (n) => { const x = new Date(n * DAY); return [x.getUTCFullYear(), x.getUTCMonth() + 1, x.getUTCDate()]; };
const wday = (n) => (((n + 4) % 7) + 7) % 7;                  // 1970-01-01 was a Thursday
const monthLen = (y, mo) => new Date(Date.UTC(y, mo, 0)).getUTCDate();
// wall-clock parts of an instant in a zone ("" the phone's own)
function wallIn(ms, tz) {
  const x = tz ? new Date(ms + tzOffset(ms, tz)) : null;
  if (!x) { const d = new Date(ms); return { y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate(), h: d.getHours(), mi: d.getMinutes(), s: d.getSeconds() }; }
  return { y: x.getUTCFullYear(), mo: x.getUTCMonth() + 1, d: x.getUTCDate(), h: x.getUTCHours(), mi: x.getUTCMinutes(), s: x.getUTCSeconds() };
}
const atWall = (n, w, tz) => { const [y, mo, d] = civil(n); return tz ? zoned(y, mo, d, w.h, w.mi, w.s, tz) : new Date(y, mo - 1, d, w.h, w.mi, w.s).getTime(); };
const intList = (v, lo, hi) => (v == null ? null : String(v).split(",").map(Number).filter((x) => Number.isInteger(x) && x !== 0 && Math.abs(x) >= lo && Math.abs(x) <= hi));
function ruleParts(rr) {
  const byday = rr.BYDAY ? String(rr.BYDAY).toUpperCase().split(",").map((x) => {
    const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(x.trim());
    return m ? { n: m[1] ? +m[1] : 0, wd: DAYCODE.indexOf(m[2]) } : null;
  }).filter(Boolean) : null;
  const R = { freq: String(rr.FREQ).toUpperCase(), interval: Math.max(1, Math.min(1000, +rr.INTERVAL || 1)), byday: byday && byday.length ? byday : null,
    bymd: intList(rr.BYMONTHDAY, 1, 31), bymonth: intList(rr.BYMONTH, 1, 12), byyd: intList(rr.BYYEARDAY, 1, 366), setpos: intList(rr.BYSETPOS, 1, 366),
    wkst: Math.max(0, DAYCODE.indexOf(String(rr.WKST || "MO").toUpperCase())) };
  for (const k of ["bymd", "bymonth", "byyd", "setpos"]) if (R[k] && !R[k].length) R[k] = null;
  return R;
}
// the days of one month a monthly (or yearly with BYMONTH) rule gives; d0: the series' day of month
function inMonth(y, mo, R, d0) {
  const first = dnum(y, mo, 1), len = monthLen(y, mo);
  let days = null;
  if (R.bymd) days = R.bymd.map((x) => (x > 0 ? x : len + 1 + x)).filter((x) => x >= 1 && x <= len).map((x) => first + x - 1);
  if (R.byday) {
    const hit = [];
    for (const { n, wd } of R.byday) {
      const all = [];
      for (let i = (wd - wday(first) + 7) % 7; i < len; i += 7) all.push(first + i);
      if (!n) hit.push(...all); else { const p = n > 0 ? all[n - 1] : all[all.length + n]; if (p != null) hit.push(p); }
    }
    days = days ? days.filter((x) => hit.includes(x)) : hit;
  }
  if (!days) days = d0 <= len ? [first + d0 - 1] : [];      // the 31st: only months that have one (RFC 5545)
  return days;
}
function inYear(y, R, m0, d0) {
  if (R.bymonth) return R.bymonth.flatMap((mo) => inMonth(y, mo, R, d0));
  const first = dnum(y, 1, 1), len = dnum(y + 1, 1, 1) - first;
  if (R.byyd) return R.byyd.map((x) => (x > 0 ? x : len + 1 + x)).filter((x) => x >= 1 && x <= len).map((x) => first + x - 1);
  if (R.bymd) return Array.from({ length: 12 }, (_, i) => inMonth(y, i + 1, R, d0)).flat();
  if (R.byday) {
    const hit = [];
    for (const { n, wd } of R.byday) {
      const all = [];
      for (let i = (wd - wday(first) + 7) % 7; i < len; i += 7) all.push(first + i);
      if (!n) hit.push(...all); else { const p = n > 0 ? all[n - 1] : all[all.length + n]; if (p != null) hit.push(p); }
    }
    return hit;
  }
  return m0 === 2 && d0 === 29 && monthLen(y, 2) < 29 ? [] : [dnum(y, m0, d0)];
}
// the sorted dates of period k
function period(k, R, b) {
  let days;
  if (R.freq === "DAILY") {
    const n = b.n + k * R.interval, [, mo, d] = civil(n);
    const ok = (!R.bymonth || R.bymonth.includes(mo)) && (!R.byday || R.byday.some((x) => x.wd === wday(n))) &&
      (!R.bymd || R.bymd.some((x) => (x > 0 ? x : monthLen(civil(n)[0], mo) + 1 + x) === d));
    days = ok ? [n] : [];
  } else if (R.freq === "WEEKLY") {
    const n = b.n + 7 * k * R.interval, ws = n - ((wday(n) - R.wkst + 7) % 7);
    const wds = R.byday ? [...new Set(R.byday.map((x) => x.wd))] : [wday(b.n)];
    days = wds.map((wd) => ws + ((wd - R.wkst + 7) % 7));
    if (R.bymonth) days = days.filter((x) => R.bymonth.includes(civil(x)[1]));
  } else if (R.freq === "MONTHLY") {
    const m = b.y * 12 + (b.mo - 1) + k * R.interval, y = Math.floor(m / 12), mo = (m % 12) + 1;
    days = R.bymonth && !R.bymonth.includes(mo) ? [] : inMonth(y, mo, R, b.d);
  } else if (R.freq === "YEARLY") days = inYear(b.y + k * R.interval, R, b.mo, b.d);
  else return null;
  days = [...new Set(days)].sort((x, y) => x - y);
  if (R.setpos) days = R.setpos.map((p) => (p > 0 ? days[p - 1] : days[days.length + p])).filter((x) => x != null).sort((x, y) => x - y);
  return days;
}
function* starts(e, from, to) {
  const base = e.allDay ? dayStart(e.start) : e.start;
  const len = e.allDay ? dayStart(e.end) - dayStart(e.start) : e.end - e.start;
  const rr = e.rrule || (e.repeat && e.repeat !== "none" ? { FREQ: { daily: "DAILY", weekdays: "WEEKLY", weekly: "WEEKLY", monthly: "MONTHLY", yearly: "YEARLY" }[e.repeat],
    BYDAY: e.repeat === "weekdays" ? "MO,TU,WE,TH,FR" : undefined } : null);
  if (!rr || !rr.FREQ) { if (base < to && base + len > from) yield base; return; }
  const R = ruleParts(rr);
  const tz = e.allDay ? "" : zoneOf(e.tz);
  const w = e.allDay ? (() => { const [y, mo, d] = e.start.split("-").map(Number); return { y, mo, d, h: 0, mi: 0, s: 0 }; })() : wallIn(base, tz);
  const b = { ...w, n: dnum(w.y, w.mo, w.d) };
  const instant = (n) => (e.allDay ? (([y, mo, d]) => new Date(y, mo - 1, d).getTime())(civil(n)) : atWall(n, w, tz));
  const ur = rr.UNTIL ? icsDate(rr.UNTIL) : null;
  const until = !ur ? Infinity : ur.ms ?? dayStart(ur.allDay) + DAY;
  const count = +rr.COUNT || Infinity;
  const ex = new Set([...(e.ex || []), ...(e.over || [])].map((x) => (typeof x === "string" ? dayStart(x) : x)));
  if (period(0, R, b) === null) { if (base < to && base + len > from) yield base; return; }   // HOURLY and finer: the first time only
  // With no COUNT nothing before the range matters: start a period or two before it (a daily event of 2019 asked for
  // this month runs about 30 periods, not thousands). With a COUNT the periods from the start are counted (2000 at most).
  let k0 = 0;
  if (count === Infinity && from - len > base) {
    const f = e.allDay ? (() => { const x = new Date(from - len); return { y: x.getFullYear(), mo: x.getMonth() + 1, d: x.getDate() }; })() : wallIn(from - len, tz);
    const fn = dnum(f.y, f.mo, f.d);
    const steps = { DAILY: fn - b.n, WEEKLY: (fn - b.n) / 7, MONTHLY: (f.y - b.y) * 12 + f.mo - b.mo, YEARLY: f.y - b.y }[R.freq];
    if (steps > 0) k0 = Math.max(0, Math.floor(steps / R.interval) - 2);
  }
  let n = 0;
  for (let k = k0; k < k0 + 2000; k++) {
    for (const day of period(k, R, b)) {
      if (day < b.n) continue;                                  // before the series starts (a weekly rule's first week)
      const t = instant(day);
      if (t > until || n >= count) return;
      n++;
      if (ex.has(t)) continue;
      if (t >= to) return;
      if (t + len > from) yield t;
    }
  }
}
function occurrences(from, to) {
  const out = [];
  const visible = new Map(db.calendars.filter((c) => c.visible !== false).map((c) => [c.id, c]));
  const each = (e, cal, readonly) => {
    const len = e.allDay ? dayStart(e.end) - dayStart(e.start) : e.end - e.start;
    for (const t of starts(e, from, to)) {
      out.push({ id: e.id, occ: t, cal: cal.id, color: cal.color, title: e.title, allDay: !!e.allDay,
        start: e.allDay ? ymd(new Date(t)) : t, end: e.allDay ? ymd(new Date(t + len + 3600000)) : t + len,
        location: e.location || "", notes: e.notes || "", repeat: e.repeat || (e.rrule ? "custom" : "none"), reminder: e.reminder ?? null, readonly });
      if (out.length > 3000) return;
    }
  };
  for (const e of db.events) { const c = visible.get(e.cal); if (c) each(e, c, !!(c.readonly || e.part)); }
  for (const c of visible.values()) if (c.kind === "sub") for (const e of loadSub(c.id)) each(e, c, true);
  return out.sort((a, b) => (a.allDay === b.allDay ? 0 : a.allDay ? -1 : 1) || (typeof a.start === "number" ? a.start : dayStart(a.start)) - (typeof b.start === "number" ? b.start : dayStart(b.start)));
}

// ---- subscriptions ----
async function fetchSub(c) {
  const url = String(c.url || "").replace(/^webcal:/i, "https:");
  c.lastTry = Date.now();
  try {
    const r = await safeFetch(url, { maxBytes: MAX_FEED, timeout: 20000, accept: "text/calendar" });
    if (r.status < 200 || r.status >= 300) throw new Error("HTTP " + r.status);
    const text = r.text;
    if (!/BEGIN:VCALENDAR/.test(text)) throw new Error("not a calendar");
    const evs = parseIcs(text);
    fs.mkdirSync(SUBS, { recursive: true });
    writeJSON(path.join(SUBS, c.id + ".json"), evs);
    subEvents.set(c.id, evs);
    c.fetchedAt = Date.now(); c.error = null; c.fails = 0;
    if (!c.nameSet) { const m = /X-WR-CALNAME:(.+)/.exec(text); if (m) c.name = unesc(m[1].trim()).slice(0, 60); }
  } catch (e) { c.error = String(e.message || e).slice(0, 120); c.fails = Math.min(20, (c.fails || 0) + 1); }
  save();
}
// next fetch: an hour after a good one; after a failure 5 min, 10, 20 ... at most 6 hours after the last try
const retryAt = (c) => (c.fails ? (c.lastTry || 0) + Math.min(6 * 3600000, 300000 * 2 ** (c.fails - 1)) : (c.fetchedAt || 0) + 3600000);
// what the API shows of a calendar: a feed's link cut to its host
function pub(c) {
  if (!c.url) return c;
  let shown = "";
  try { const u = new URL(String(c.url).replace(/^webcal:/i, "https:")); shown = u.protocol + "//" + u.host + "/…"; } catch { shown = "(link)"; }
  const { url, ...rest } = c;
  return { ...rest, url: shown };
}
const pubAll = () => db.calendars.map(pub);
let refreshing = null;
function refreshSubs(force) {
  if (refreshing) return refreshing;
  const due = db.calendars.filter((c) => c.kind === "sub" && (force || Date.now() >= retryAt(c)));
  if (!due.length) return Promise.resolve();
  refreshing = Promise.all(due.map(fetchSub)).then(() => { refreshing = null; broadcast({ type: "calendar" }); schedule(); });
  return refreshing;
}

// ---- reminders ----
let notified = new Set(readJSON(NOTIFIED, []));
let backup = 0;
const remKey = (o) => o.id + "|" + o.occ;
const nineOn = (day) => { const [y, m, d] = day.split("-").map(Number); return new Date(y, m - 1, d, 9).getTime(); };   // 9:00 on a clock-change day too
function upcoming(now) {
  const out = [];
  for (const o of occurrences(now - 60000, now + 3 * DAY + DAY)) {
    if (o.reminder == null || o.readonly && o.reminder == null) continue;
    const startMs = o.allDay ? nineOn(o.start) : o.start;     // all day: at 9:00 that day
    const at = startMs - o.reminder * 60000;
    if (at > now - 120000 && at < now + 3 * DAY && !notified.has(remKey(o))) out.push({ at, o });
  }
  return out.sort((a, b) => a.at - b.at).slice(0, 40);
}
function schedule() {
  const now = Date.now(), up = upcoming(now);
  wakeups.set("calendar", up.map(({ at, o }) => ({ id: remKey(o), at, label: o.title })));   // phone-alarmd wakes the phone
  clearTimeout(backup);
  if (up.length) backup = setTimeout(() => due(up.filter((x) => x.at <= Date.now() + 1000).map((x) => remKey(x.o))), Math.max(1000, Math.min(up[0].at - now, 0x7fffffff)));
}
const timeText = (o) => o.allDay ? "All day" : fmtTime(new Date(o.start)) + " to " + fmtTime(new Date(o.end));
async function due(ids) {
  const want = new Set(ids || []);
  const now = Date.now();
  for (const o of occurrences(now - 2 * DAY, now + 2 * DAY)) {
    const k = remKey(o);
    if (!want.has(k) || notified.has(k)) continue;
    const at = (o.allDay ? nineOn(o.start) : o.start) - (o.reminder || 0) * 60000;
    if (o.reminder == null || at > now + 60000) continue;        // only what is due now: a caller cannot make one come early
    notified.add(k);
    await notify({ app: "Calendar", desktopEntry: "phone-calendar", icon: "/apps/calendar/icon.png", title: o.title,
      body: timeText(o) + (o.location ? "\n" + o.location : ""), tag: "cal-" + k, navigate: { view: "app", app: "calendar" } }).catch(() => {});
  }
  notified = new Set([...notified].slice(-500));
  try { writeJSON(NOTIFIED, [...notified]); } catch { /* full */ }
  schedule();
}

// ---- account calendars (shell/accounts.mjs syncs them over CalDAV) ----
// A calendar of kind "dav": {id, name, color, visible, kind:"dav", acct, href, readonly}. Its events carry
// sync: {href, etag, raw, uid, dirty} (raw: the server's copy, so the phone rewrites only what it changed); a changed time
// of a series is its own event with part: true (shown, not editable). Deleted events wait in db.gone until the
// sync deletes them on the server.
const calOf = (e) => db.calendars.find((c) => c.id === e.cal);
const writable = (c) => c.kind === "local" || (c.kind === "dav" && !c.readonly);
function tomb(e) {
  const c = calOf(e);
  if (e.sync && e.sync.href && c && c.kind === "dav") db.gone.push({ acct: c.acct, cal: c.id, href: e.sync.href, etag: e.sync.etag || null });
  if (c && c.kind === "dav") changedSync();
}
let syncHook = null;          // accounts.mjs: called (debounced there) when an account calendar changed here
const changedSync = () => { if (syncHook) try { syncHook("calendar"); } catch { /* the next timer syncs */ } };
const HEX = /^#[0-9a-f]{6}$/i;
export const dav = {
  onChange(fn) { syncHook = fn; },
  calendars: (acct) => db.calendars.filter((c) => c.kind === "dav" && c.acct === acct),
  // the account's calendars as the server lists them: new ones added, gone ones removed with their events
  setCalendars(acct, cols) {
    const mine = dav.calendars(acct), seen = new Set();
    for (const col of cols) {
      seen.add(col.href);
      let c = mine.find((x) => x.href === col.href);
      if (!c) { c = { id: newId(), name: "", color: HEX.test(col.color || "") ? col.color : COLORS[db.calendars.length % COLORS.length], visible: true, kind: "dav", acct, href: col.href }; db.calendars.push(c); }
      if (!c.nameSet) c.name = String(col.name || "Calendar").slice(0, 60);
      c.readonly = !!col.readonly;
      c.account = col.account || c.account || "";
    }
    for (const c of mine) if (!seen.has(c.href)) dav.dropCalendar(c.id);
    return dav.calendars(acct);
  },
  dropCalendar(id) {
    raws.mark(id);
    db.calendars = db.calendars.filter((c) => c.id !== id);
    db.events = db.events.filter((e) => e.cal !== id);
    db.gone = db.gone.filter((t) => t.cal !== id);
  },
  dropAccount(acct) { for (const c of dav.calendars(acct)) dav.dropCalendar(c.id); db.gone = db.gone.filter((t) => t.acct !== acct); dav.commit(); },
  // {href: {etag, dirty}} of a calendar's events (the main event of each server object)
  index(calId) { const m = new Map(); for (const e of db.events) if (e.cal === calId && !e.part && e.sync && e.sync.href) m.set(e.sync.href, { etag: e.sync.etag, dirty: !!e.sync.dirty, id: e.id }); return m; },
  // the server's copy of one object: replaces what the phone had for it (the main event keeps its id: reminders and an
  // open event sheet stay pointed at it)
  apply(calId, href, etag, raw) {
    const old = db.events.filter((e) => e.cal === calId && e.sync && e.sync.href === href);
    if (!old.length && db.events.length >= 4 * MAX_EVENTS) throw new Error("the calendars hold " + db.events.length + " events already");
    const keepId = (old.find((e) => !e.part) || {}).id;
    raws.mark(calId);
    db.events = db.events.filter((e) => !old.includes(e));
    const evs = parseIcs(raw);
    const main = evs.find((x) => x.recur == null) || null;
    const id = keepId || newId();
    evs.forEach((x, i) => {
      const isMain = x === main;
      const e = { id: isMain ? id : id + "~" + i, cal: calId, title: x.title, allDay: !!x.allDay, start: x.start, end: x.end, location: x.location, notes: x.notes,
        ex: x.ex, repeat: x.rrule ? repeatOf(x.rrule) : "none", reminder: x.alarm ?? null };
      if (x.rrule) e.rrule = x.rrule;
      if (x.tz) e.tz = x.tz;
      if (x.over) e.over = x.over;
      if (isMain) e.sync = { href, etag, raw: String(raw).slice(0, 200000), uid: x.uid || null, dirty: false };
      else { e.part = true; e.sync = { href }; }
      db.events.push(e);
    });
  },
  removeHref(calId, href) { db.events = db.events.filter((e) => !(e.cal === calId && e.sync && e.sync.href === href)); },
  dirty: (calId) => db.events.filter((e) => e.cal === calId && !e.part && e.sync && e.sync.dirty),
  done(id, href, etag, raw) {
    const e = db.events.find((x) => x.id === id);
    if (!e) return;
    e.sync = { ...e.sync, href, etag: etag || null, raw: String(raw).slice(0, 200000), dirty: false };
    raws.mark(e.cal);
    if (!e.sync.uid) { const m = /^UID:(.+)$/m.exec(String(raw).replace(/\r/g, "")); if (m) e.sync.uid = m[1].trim(); }
    for (const x of db.events) if (x.part && x.sync && x.sync.href === href && x.cal === e.cal) x.sync = { href };
  },
  tombs: (acct) => db.gone.filter((t) => t.acct === acct),
  forget(t) { db.gone = db.gone.filter((x) => x !== t); },
  toIcs: (e) => toIcs(e, e.sync && e.sync.raw),
  commit() { save(); schedule(); broadcast({ type: "calendar" }); },
};

// ---- editing one time of a series (#148) ----
const repeats = (e) => !!(e.rrule || (e.repeat && e.repeat !== "none"));
const localDay = (v) => (typeof v === "string" ? v : ymd(new Date(v)));
const dayDiff = (a, b) => Math.round((dayStart(b) - dayStart(a)) / DAY);       // whole days from date a to date b
const plusDays = (day, n) => { const [y, m, d] = day.split("-").map(Number); return ymd(new Date(y, m - 1, d + n)); };
// e: what the editor sent for the time that starts at occ. The days it moved and its new time of day (or all day)
// go onto the series' own first date; the cancelled dates move the same way, so they keep cancelling.
function shiftSeries(old, e, occ) {
  const shift = dayDiff(localDay(occ), localDay(e.start));
  const first = plusDays(localDay(old.start), shift);
  const at = (day, ofTime) => { const [y, m, d] = day.split("-").map(Number); const t = new Date(ofTime); return new Date(y, m - 1, d, t.getHours(), t.getMinutes(), t.getSeconds()).getTime(); };
  if (e.allDay) {
    const days = dayDiff(e.start, e.end);
    e.start = first; e.end = plusDays(first, Math.max(1, days));
  } else {
    const len = e.end - e.start;
    e.start = at(first, e.start); e.end = e.start + len;
  }
  if (Array.isArray(old.ex)) old.ex = old.ex.map((x) => { const day = plusDays(localDay(x), shift); return e.allDay ? day : at(day, e.start); });
}

// ---- routes ----
const cleanEvent = (b, old) => {
  const allDay = !!b.allDay;
  const e = { id: old ? old.id : newId(), cal: String(b.cal || "personal"), title: String(b.title || "").trim().slice(0, 300) || "New event", allDay,
    location: String(b.location || "").slice(0, 300), notes: String(b.notes || "").slice(0, 4000), repeat: REPEATS.includes(b.repeat) ? b.repeat : b.repeat === "custom" && old && old.rrule ? "custom" : "none",
    reminder: b.reminder == null || b.reminder === "" ? null : Math.max(0, Math.min(60 * 24 * 7, Number(b.reminder) || 0)) };
  if (allDay) {
    if (!DATE_RE.test(b.start || "")) return null;
    e.start = b.start; e.end = DATE_RE.test(b.end || "") && b.end > b.start ? b.end : ymd(new Date(dayStart(b.start) + DAY + 3600000));
  } else {
    e.start = Number(b.start); e.end = Number(b.end);
    if (!Number.isFinite(e.start)) return null;
    if (!Number.isFinite(e.end) || e.end <= e.start) e.end = e.start + 3600000;
  }
  return e;
};
export async function handle(p, method, b, url) {
  if (!p.startsWith("/api/calendar/")) return undefined;
  if (p === "/api/calendar/calendars") {
    if (method !== "POST") { refreshSubs(false); return { ok: true, calendars: pubAll() }; }
    { const no = lockRefusal(); if (no) return no; }
    if (b.action === "add") {
      const isSub = !!b.url;
      if (isSub && !/^(https?|webcal):\/\//i.test(String(b.url))) return { ok: false, error: "The link starts with https:// or webcal://" };
      if (isSub && db.calendars.filter((x) => x.kind === "sub").length >= 30) return { ok: false, error: "That is 30 subscriptions already" };
      const c = { id: newId(), name: String(b.name || (isSub ? "Subscribed" : "Calendar")).slice(0, 60), color: COLORS.includes(b.color) ? b.color : COLORS[db.calendars.length % COLORS.length],
        visible: true, kind: isSub ? "sub" : "local", ...(isSub ? { url: String(b.url).slice(0, 2000), nameSet: !!b.name } : {}) };
      db.calendars.push(c); save();
      if (isSub) await fetchSub(c);
      broadcast({ type: "calendar" });
      return { ok: true, calendar: pub(c), calendars: pubAll() };
    }
    const c = db.calendars.find((x) => x.id === b.id);
    if (!c) return { ok: false, error: "no such calendar" };
    if (b.action === "delete") {
      if (c.kind === "dav") return { ok: false, error: "This calendar comes from an account: hide it here, or remove the account in Settings > Accounts" };
      if (c.kind === "local" && db.calendars.filter((x) => x.kind === "local").length === 1) return { ok: false, error: "Keep at least one calendar of your own" };
      db.calendars = db.calendars.filter((x) => x !== c);
      db.events = db.events.filter((e) => e.cal !== c.id);
      try { fs.rmSync(path.join(SUBS, c.id + ".json"), { force: true }); } catch { /* none */ }
      subEvents.delete(c.id);
    } else {
      if (typeof b.name === "string" && b.name.trim()) { c.name = b.name.trim().slice(0, 60); c.nameSet = true; }
      if (COLORS.includes(b.color)) c.color = b.color;
      if (typeof b.visible === "boolean") c.visible = b.visible;
    }
    save(); schedule(); broadcast({ type: "calendar" });
    return { ok: true, calendars: pubAll() };
  }
  if (p === "/api/calendar/events" && method === "GET") {
    const from = Number(url && url.searchParams.get("from")) || Date.now() - 31 * DAY, to = Number(url && url.searchParams.get("to")) || from + 62 * DAY;
    if (to - from > 400 * DAY) return { ok: false, error: "range too long" };
    return { ok: true, events: occurrences(from, to) };
  }
  if (method !== "POST") return undefined;
  // phone-alarmd: wake-ups that came (wakeups.mjs routes each to its module: calendar, reminders); also while locked
  if (p === "/api/calendar/due") { await wakeups.due(Array.isArray(b.ids) ? b.ids.slice(0, 100).map(String) : []); return { ok: true }; }
  { const no = lockRefusal(); if (no) return no; }
  if (p === "/api/calendar/event") {
    const old = b.id ? db.events.find((e) => e.id === b.id) : null;
    if (b.id && !old) return { ok: false, error: "That event is in a subscribed calendar and cannot change here" };
    if (old && (old.part || (calOf(old) || {}).readonly)) return { ok: false, error: "That event cannot change here: the account shares it read-only, or it is one changed time of a series" };
    const cal = db.calendars.find((c) => c.id === b.cal && writable(c)) || (old && db.calendars.find((c) => c.id === old.cal && writable(c))) || db.calendars.find((c) => c.kind === "local");
    const e = cleanEvent({ ...b, cal: cal && cal.id }, old);
    if (!e) return { ok: false, error: "A start date is needed" };
    // One time of a repeating event was edited (occ: that time's start, from the events list): the series keeps its own
    // start, moved by what the owner changed on that time (#148: it used to take that time as the series' start, so
    // every earlier time vanished, and for an account calendar on the server too). Repeat set to Never: that time only.
    const occ = b.occ == null || b.occ === "" ? NaN : Number(b.occ);
    if (old && Number.isFinite(occ) && repeats(old) && e.repeat !== "none") shiftSeries(old, e, occ);
    // the phone writes a changed time in its own zone (toIcs): the old zone no longer applies
    if (old && (old.start !== e.start || old.end !== e.end || !!old.allDay !== e.allDay || (old.repeat || "none") !== e.repeat)) delete old.tz;
    if (old && e.repeat !== "custom") delete old.rrule;       // a named repeat replaces the server's rule
    // account calendars: the change goes to the server at the next sync (shell/accounts.mjs); moved out of one, the
    // server's copy is deleted there
    const sync = old && old.sync && old.cal === e.cal ? { ...old.sync } : null;
    if (old && old.sync && old.cal !== e.cal) tomb(old);
    if (old) { Object.assign(old, e); delete old.sync; } else db.events.push(e);
    const ev = old || e;
    if (cal && cal.kind === "dav") { ev.sync = { ...(sync || {}), dirty: true }; changedSync(); }
    save(); schedule(); broadcast({ type: "calendar" });
    return { ok: true, event: ev };
  }
  if (p === "/api/calendar/event/delete") {
    const e = db.events.find((x) => x.id === b.id);
    if (!e) return { ok: false, error: "no such event" };
    if (e.part || (calOf(e) || {}).readonly) return { ok: false, error: "That event cannot be deleted here" };
    tomb(e);
    db.events = db.events.filter((x) => x !== e && !(e.sync && e.sync.href && x.part && x.sync && x.sync.href === e.sync.href));
    save(); schedule(); broadcast({ type: "calendar" });
    return { ok: true };
  }
  if (p === "/api/calendar/refresh") { await refreshSubs(true); return { ok: true, calendars: pubAll() }; }
  if (p === "/api/calendar/import") {
    // the real file (links followed), inside the home folder, not a hidden one (~/.ssh, ~/.local ...), 8 MB at most
    let f;
    try { f = fs.realpathSync(path.resolve(HOME, String(b.path || ""))); } catch { return { ok: false, error: "Could not read the file" }; }
    let home = HOME; try { home = fs.realpathSync(HOME); } catch { /* as is */ }
    if (!f.startsWith(home + "/") || !/\.ics$/i.test(f) || path.relative(home, f).split(path.sep).some((x) => x.startsWith("."))) return { ok: false, error: "An .ics file in your home folder" };
    let text;
    try {
      const st = fs.statSync(f);
      if (!st.isFile()) return { ok: false, error: "An .ics file in your home folder" };
      if (st.size > MAX_FEED) return { ok: false, error: "The file is too big (8 MB at most)" };
      text = fs.readFileSync(f, "utf8");
    } catch { return { ok: false, error: "Could not read the file" }; }
    const evs = parseIcs(text);
    if (!evs.length) return { ok: false, error: "No events in that file" };
    const c = { id: newId(), name: path.basename(f, path.extname(f)).slice(0, 60), color: COLORS[db.calendars.length % COLORS.length], visible: true, kind: "local" };
    db.calendars.push(c);
    for (const e of evs) db.events.push({ ...e, id: newId(), cal: c.id, repeat: "none", reminder: null });
    save(); schedule(); broadcast({ type: "calendar" });
    return { ok: true, calendar: c, count: evs.length };
  }
  return undefined;
}

migrate();
wakeups.onDue("calendar", (ids) => due(ids));
setTimeout(() => { schedule(); refreshSubs(false); }, 6000);
setInterval(() => { refreshSubs(false); schedule(); }, 6 * 3600000).unref?.();
export const _test = { parseIcs, starts, occurrences, icsDate, zoned, toIcs, repeatOf, zoneOf, wallIn, db: () => db, migrate };
