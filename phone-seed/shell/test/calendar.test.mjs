// Checks for shell/calendar.mjs and shell/safefetch.mjs (ui lane, boards #65 and #69, security review #68, issue
// #1012). node --test shell/test/calendar.test.mjs
// HOME and XDG_RUNTIME_DIR point at a temporary folder before the modules load (util.mjs reads them once).

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

process.env.TZ = "America/Los_Angeles";       // the phone's zone in these checks (repeats step in a series' own zone)
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "cal-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const HOME = fs.realpathSync(process.env.HOME);
const { privateAddress, safeFetch } = await import("../safefetch.mjs");
const C = await import("../calendar.mjs");
const LOCK = path.join(process.env.XDG_RUNTIME_DIR, "phone-locked");
const STATE = path.join(HOME, ".local/share/phone");

test("private, loopback and link-local addresses are refused, public ones are not", () => {
  for (const ip of ["127.0.0.1", "127.8.9.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "fc12::5", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::", "[::1]", "not-an-ip",
    "::a00:1", "::7f00:1", "::1.2.3.4"])   // IPv4-compatible in hex too (bug audit 2026-11-18)
    assert.equal(privateAddress(ip), true, ip);
  for (const ip of ["8.8.8.8", "142.250.72.14", "172.32.0.1", "100.128.0.1", "2607:f8b0:4005:80b::200e", "64:ff9b::8.8.8.8"]) assert.equal(privateAddress(ip), false, ip);
});

test("safeFetch: the phone itself and the home network are never fetched", async () => {
  for (const u of ["http://127.0.0.1:9/", "http://localhost:9/", "http://[::1]:9/", "http://10.0.0.1/", "http://169.254.169.254/latest/meta-data/", "http://printer.local/", "http://2130706433/"])
    await assert.rejects(safeFetch(u, { timeout: 2000 }), (e) => e.code === "EPRIVATE", u);
  await assert.rejects(safeFetch("file:///etc/passwd"), (e) => e.code === "EPROTO");
  await assert.rejects(safeFetch("ftp://example.com/x.ics"), (e) => e.code === "EPROTO");
  await assert.rejects(safeFetch("https://user:pw@example.com/x.ics"), (e) => e.code === "EPROTO");
});

test("safeFetch: a redirect is checked again, big bodies are cut off", async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === "/to-lan") { res.writeHead(302, { Location: "http://10.255.255.1/x.ics" }); return res.end(); }
    if (req.url === "/to-self") { res.writeHead(301, { Location: "/ok" }); return res.end(); }
    if (req.url === "/loop") { res.writeHead(302, { Location: "/loop" }); return res.end(); }
    if (req.url === "/big") { res.writeHead(200); const chunk = Buffer.alloc(1 << 20, 65); let n = 0; const go = () => { while (n < 12) { n++; if (!res.write(chunk)) return res.once("drain", go); } res.end(); }; return go(); }
    if (req.url === "/biglen") { res.writeHead(200, { "Content-Length": String(20 << 20) }); return res.end("x"); }
    res.writeHead(200, { "Content-Type": "text/calendar" }); res.end("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + srv.address().port;
  const only127 = (ip) => ip === "127.0.0.1";          // the local server stands in for the internet
  try {
    assert.match((await safeFetch(base + "/to-self", { privateOk: only127 })).text, /VCALENDAR/);
    await assert.rejects(safeFetch(base + "/to-lan", { privateOk: only127 }), (e) => e.code === "EPRIVATE");
    await assert.rejects(safeFetch(base + "/loop", { privateOk: only127 }), (e) => e.code === "EREDIRECTS");
    await assert.rejects(safeFetch(base + "/big", { privateOk: only127, maxBytes: 8 << 20 }), (e) => e.code === "ETOOBIG");
    await assert.rejects(safeFetch(base + "/biglen", { privateOk: only127 }), (e) => e.code === "ETOOBIG");
  } finally { srv.close(); }
});

test("a feed on the home network fails, backs off, and the API never shows the full link", async () => {
  fs.rmSync(LOCK, { force: true });
  const r = await C.handle("/api/calendar/calendars", "POST", { action: "add", url: "webcal://192.168.1.20/secret/abcdef0123456789/basic.ics" });
  assert.equal(r.ok, true);
  assert.match(r.calendar.error, /your own network/);
  assert.equal(r.calendar.fails, 1);
  assert.equal(r.calendar.url, "https://192.168.1.20/…");
  const g = await C.handle("/api/calendar/calendars", "GET", {});
  assert.ok(g.calendars.every((c) => !c.url || c.url.endsWith("/…")));
  assert.ok(!JSON.stringify(g).includes("abcdef0123456789"));
  // stored in full (the next fetch needs it), shown cut
  assert.ok(fs.readFileSync(path.join(STATE, "calendar.json"), "utf8").includes("abcdef0123456789"));
  // a failed feed is not fetched again on every GET (5 minutes first)
  const tries = JSON.parse(fs.readFileSync(path.join(STATE, "calendar.json"), "utf8")).calendars.find((c) => c.id === r.calendar.id).lastTry;
  await C.handle("/api/calendar/calendars", "GET", {});
  await new Promise((ok) => setTimeout(ok, 100));
  assert.equal(JSON.parse(fs.readFileSync(path.join(STATE, "calendar.json"), "utf8")).calendars.find((c) => c.id === r.calendar.id).lastTry, tries);
  await C.handle("/api/calendar/calendars", "POST", { action: "delete", id: r.calendar.id });
});

test("changes are refused while locked; phone-alarmd's /due still works", async () => {
  fs.writeFileSync(LOCK, "");
  try {
    for (const [p, b] of [["/api/calendar/event", { title: "x", allDay: true, start: "2026-11-09" }], ["/api/calendar/event/delete", { id: "x" }],
      ["/api/calendar/calendars", { action: "add", name: "x" }], ["/api/calendar/refresh", {}], ["/api/calendar/import", { path: "a.ics" }]]) {
      const r = await C.handle(p, "POST", b);
      assert.equal(r.code, "locked", p);
    }
    assert.equal((await C.handle("/api/calendar/due", "POST", { ids: [] })).ok, true);
    assert.equal((await C.handle("/api/calendar/calendars", "GET", {})).ok, true);
  } finally { fs.rmSync(LOCK, { force: true }); }
});

test("a reminder id that is not due yet notifies nothing", async () => {
  const start = Date.now() + 5 * 3600000;
  const r = await C.handle("/api/calendar/event", "POST", { title: "Later", allDay: false, start, end: start + 3600000, reminder: 10 });
  assert.equal(r.ok, true);
  const key = r.event.id + "|" + start;
  await C.handle("/api/calendar/due", "POST", { ids: ["calendar:" + key, key] });
  const notified = JSON.parse(fs.readFileSync(path.join(STATE, "calendar-notified.json"), "utf8") || "[]");
  assert.ok(!notified.includes(key));
  await C.handle("/api/calendar/event/delete", "POST", { id: r.event.id });
});

test(".ics import: only real files in the home folder, not hidden ones, not through a link, 8 MB at most", async () => {
  const ics = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:a\r\nSUMMARY:Imported\r\nDTSTART;VALUE=DATE:20261110\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  fs.writeFileSync(path.join(HOME, "good.ics"), ics);
  const ok = await C.handle("/api/calendar/import", "POST", { path: path.join(HOME, "good.ics") });
  assert.equal(ok.ok, true); assert.equal(ok.count, 1);
  fs.mkdirSync(path.join(HOME, ".secret"), { recursive: true });
  fs.writeFileSync(path.join(HOME, ".secret/x.ics"), ics);
  assert.equal((await C.handle("/api/calendar/import", "POST", { path: path.join(HOME, ".secret/x.ics") })).ok, false);
  const outside = path.join(TMP, "outside.ics"); fs.writeFileSync(outside, ics);
  fs.symlinkSync(outside, path.join(HOME, "link.ics"));
  assert.equal((await C.handle("/api/calendar/import", "POST", { path: path.join(HOME, "link.ics") })).ok, false);
  assert.equal((await C.handle("/api/calendar/import", "POST", { path: "../outside.ics" })).ok, false);
  fs.writeFileSync(path.join(HOME, "big.ics"), Buffer.alloc((8 << 20) + 10, 32));
  assert.match((await C.handle("/api/calendar/import", "POST", { path: path.join(HOME, "big.ics") })).error, /too big/);
});

test("old repeating events find this month's dates quickly and exactly", () => {
  const { starts } = C._test;
  const from = new Date(2026, 9, 1).getTime(), to = new Date(2026, 10, 1).getTime();
  const dates = (e) => [...starts(e, from, to)].map((t) => { const d = new Date(t); return d.getMonth() + 1 + "/" + d.getDate(); });
  const at = (y, m, d, h = 9) => new Date(y, m - 1, d, h).getTime();
  // daily since 2015: every day of October
  assert.equal(dates({ start: at(2015, 3, 2), end: at(2015, 3, 2, 10), rrule: { FREQ: "DAILY" } }).length, 31);
  // every other day since 2015-03-02 keeps its parity
  const d2 = dates({ start: at(2015, 3, 2), end: at(2015, 3, 2, 10), rrule: { FREQ: "DAILY", INTERVAL: "2" } });
  const first = Math.round((new Date(2026, 9, 1, 9) - new Date(2015, 2, 2, 9)) / 86400000) % 2 === 0 ? 1 : 2;
  assert.equal(d2[0], "10/" + first);
  // monthly on the 31st since 2015: October has one, 3 months skipped elsewhere
  assert.deepEqual(dates({ start: at(2015, 1, 31), end: at(2015, 1, 31, 10), rrule: { FREQ: "MONTHLY" } }), ["10/31"]);
  // every 3 months from 2016-01-15: Jan, Apr, Jul, Oct
  assert.deepEqual(dates({ start: at(2016, 1, 15), end: at(2016, 1, 15, 10), rrule: { FREQ: "MONTHLY", INTERVAL: "3" } }), ["10/15"]);
  // yearly birthday from 1990
  assert.deepEqual(dates({ start: at(1990, 10, 19), end: at(1990, 10, 19, 10), rrule: { FREQ: "YEARLY" } }), ["10/19"]);
  // weekly Tue and Thu since 2018
  assert.deepEqual(dates({ start: at(2018, 1, 2), end: at(2018, 1, 2, 10), rrule: { FREQ: "WEEKLY", BYDAY: "TU,TH" } }),
    ["10/1", "10/6", "10/8", "10/13", "10/15", "10/20", "10/22", "10/27", "10/29"]);
  // a COUNT still counts from the start: 10 days in 2019 are long over
  assert.deepEqual(dates({ start: at(2019, 1, 1), end: at(2019, 1, 1, 10), rrule: { FREQ: "DAILY", COUNT: "10" } }), []);
  // and it is quick: 2000 daily events since 2010
  const t0 = Date.now();
  for (let i = 0; i < 2000; i++) [...starts({ start: at(2010, 1, 1 + (i % 28)), end: at(2010, 1, 1 + (i % 28), 10), rrule: { FREQ: "DAILY" } }, from, to)];
  assert.ok(Date.now() - t0 < 1500, "took " + (Date.now() - t0) + " ms");
});

// ---- #134: RRULE parts beyond weekly BYDAY, and series in another zone ----
const ICS = (rule, start = "DTSTART;TZID=America/Los_Angeles:20260106T100000", extra = "") =>
  "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:r1\r\nSUMMARY:R\r\n" + start + "\r\nDURATION:PT1H\r\nRRULE:" + rule + "\r\n" + extra + "END:VEVENT\r\nEND:VCALENDAR\r\n";
const inRange = (e, a, b) => [...C._test.starts(e, new Date(a).getTime(), new Date(b).getTime())];
const days = (ts) => ts.map((t) => { const d = new Date(t); return d.getMonth() + 1 + "/" + d.getDate(); });
const one = (rule, start, extra) => C._test.parseIcs(ICS(rule, start, extra))[0];

test("monthly: the second Tuesday, the last Friday, the last day of the month", () => {
  assert.deepEqual(days(inRange(one("FREQ=MONTHLY;BYDAY=2TU"), "2026-01-01", "2026-05-01")), ["1/13", "2/10", "3/10", "4/14"]);
  assert.deepEqual(days(inRange(one("FREQ=MONTHLY;BYDAY=-1FR"), "2026-01-01", "2026-05-01")), ["1/30", "2/27", "3/27", "4/24"]);
  assert.deepEqual(days(inRange(one("FREQ=MONTHLY;BYMONTHDAY=-1"), "2026-01-01", "2026-05-01")), ["1/31", "2/28", "3/31", "4/30"]);
  // the last weekday of the month (BYSETPOS)
  assert.deepEqual(days(inRange(one("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1"), "2026-01-01", "2026-06-01")), ["1/30", "2/27", "3/31", "4/30", "5/29"]);
  // the 15th and the last day, every other month, five times
  assert.deepEqual(days(inRange(one("FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=15,-1;COUNT=5", "DTSTART;TZID=America/Los_Angeles:20260115T100000"), "2026-01-01", "2027-01-01")),
    ["1/15", "1/31", "3/15", "3/31", "5/15"]);
  // the time of day stays 10:00 on both sides of the March change
  assert.ok(inRange(one("FREQ=MONTHLY;BYDAY=2TU"), "2026-01-01", "2026-05-01").every((t) => new Date(t).getHours() === 10));
});

test("yearly: the fourth Thursday of November, BYMONTH with BYMONTHDAY, BYYEARDAY, Feb 29", () => {
  const tg = one("FREQ=YEARLY;BYMONTH=11;BYDAY=4TH", "DTSTART;VALUE=DATE:20261126");
  assert.deepEqual(inRange(tg, "2026-01-01", "2030-01-01").map((t) => new Date(t).getFullYear() + "/" + days([t])[0]), ["2026/11/26", "2027/11/25", "2028/11/23", "2029/11/22"]);
  assert.deepEqual(days(inRange(one("FREQ=YEARLY;BYMONTH=1,7;BYMONTHDAY=4", "DTSTART;TZID=America/Los_Angeles:20260104T100000"), "2026-01-01", "2027-01-01")), ["1/4", "7/4"]);
  assert.deepEqual(days(inRange(one("FREQ=YEARLY;BYYEARDAY=-1", "DTSTART;TZID=America/Los_Angeles:20261231T100000"), "2026-01-01", "2028-01-01")), ["12/31", "12/31"]);
  assert.deepEqual(inRange(one("FREQ=YEARLY", "DTSTART;VALUE=DATE:20240229"), "2024-01-01", "2033-01-01").map((t) => new Date(t).getFullYear()), [2024, 2028, 2032]);
  // the old rule kept: yearly on the start's date
  assert.deepEqual(days(inRange(one("FREQ=YEARLY", "DTSTART;TZID=America/Los_Angeles:19901019T090000"), "2026-01-01", "2027-01-01")), ["10/19"]);
});

test("a London series stays at 9:00 London through the weeks the US and UK clocks differ", () => {
  const e = one("FREQ=WEEKLY;BYDAY=MO,WE", "DTSTART;TZID=Europe/London:20261005T090000");
  assert.equal(e.tz, "Europe/London");
  const ts = inRange(e, "2026-10-19", "2026-11-12");
  const london = ts.map((t) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(t));
  assert.ok(london.every((x) => x === "09:00"), london.join(" "));
  // seen from the phone (Los Angeles): 1:00 while both have summer time, 2:00 between Oct 25 and Nov 1, 1:00 after
  assert.deepEqual(ts.map((t) => days([t])[0] + " " + new Date(t).getHours()), ["10/19 1", "10/21 1", "10/26 2", "10/28 2", "11/2 1", "11/4 1", "11/9 1", "11/11 1"]);
});

test("an EXDATE written in UTC or another zone still cancels its time", () => {
  const e = one("FREQ=WEEKLY", "DTSTART;TZID=America/New_York:20261005T100000", "EXDATE:20261102T150000Z\r\nEXDATE;TZID=Europe/Paris:20261019T160000\r\n");
  const ny = inRange(e, "2026-10-01", "2026-11-20").map((t) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "numeric", day: "numeric" }).format(t));
  assert.deepEqual(ny, ["10/5", "10/12", "10/26", "11/9", "11/16"]);
});

test("a changed time (RECURRENCE-ID) is kept apart from the cancelled dates and still skipped", () => {
  const ics = ICS("FREQ=WEEKLY", "DTSTART;TZID=America/Los_Angeles:20261005T100000", "EXDATE;TZID=America/Los_Angeles:20261012T100000\r\n") +
    "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:r1\r\nRECURRENCE-ID;TZID=America/Los_Angeles:20261019T100000\r\nSUMMARY:R moved\r\nDTSTART;TZID=America/Los_Angeles:20261019T150000\r\nDURATION:PT1H\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  const evs = C._test.parseIcs(ics), m = evs.find((x) => x.recur == null);
  assert.equal(m.ex.length, 1);
  assert.equal(m.over.length, 1);
  assert.deepEqual(days(inRange(m, "2026-10-01", "2026-10-30")), ["10/5", "10/26"]);
});

// ---- #148: editing one time of a series moves the series, not its start ----
test("editing one time of a weekly event keeps the earlier times; a moved time moves the series and its cancelled dates", async () => {
  fs.rmSync(LOCK, { force: true });
  const at = (m, d, h) => new Date(2026, m - 1, d, h).getTime();
  const r = await C.handle("/api/calendar/event", "POST", { title: "Standup", allDay: false, start: at(10, 5, 9), end: at(10, 5, 10), repeat: "weekly" });
  assert.equal(r.ok, true);
  const id = r.event.id;
  C._test.db().events.find((x) => x.id === id).ex = [at(10, 12, 9)];          // Oct 12 cancelled
  // the Nov 9 time, title changed only
  let u = await C.handle("/api/calendar/event", "POST", { id, occ: at(11, 9, 9), title: "Standup!", allDay: false, start: at(11, 9, 9), end: at(11, 9, 10), repeat: "weekly" });
  assert.equal(u.ok, true);
  assert.equal(u.event.start, at(10, 5, 9), "the series still starts on Oct 5");
  const list = (a, b) => C._test.occurrences(new Date(2026, a[0] - 1, a[1]).getTime(), new Date(2026, b[0] - 1, b[1]).getTime()).filter((o) => o.id === id);
  assert.deepEqual(list([10, 1], [10, 27]).map((o) => new Date(o.start).getDate()), [5, 19, 26]);
  // the Nov 9 time moved to 10:30 (across the Nov 1 clock change): every time is at 10:30, Oct 12 still cancelled
  u = await C.handle("/api/calendar/event", "POST", { id, occ: at(11, 9, 9), title: "Standup!", allDay: false, start: new Date(2026, 10, 9, 10, 30).getTime(), end: new Date(2026, 10, 9, 11, 30).getTime(), repeat: "weekly" });
  assert.equal(new Date(u.event.start).getDate(), 5);
  assert.deepEqual(list([10, 1], [11, 17]).map((o) => { const d = new Date(o.start); return d.getMonth() + 1 + "/" + d.getDate() + " " + d.getHours() + ":" + d.getMinutes(); }),
    ["10/5 10:30", "10/19 10:30", "10/26 10:30", "11/2 10:30", "11/9 10:30", "11/16 10:30"]);
  // moved a day later from its Nov 16 time: the series moves to Tuesdays, from Oct 6
  u = await C.handle("/api/calendar/event", "POST", { id, occ: new Date(2026, 10, 16, 10, 30).getTime(), title: "Standup!", allDay: false, start: new Date(2026, 10, 17, 10, 30).getTime(), end: new Date(2026, 10, 17, 11, 30).getTime(), repeat: "weekly" });
  assert.equal(new Date(u.event.start).getDate(), 6);
  assert.deepEqual(list([10, 1], [10, 21]).map((o) => new Date(o.start).getDate()), [6, 20]);   // Oct 13 is the moved cancelled date
  // Repeat set to Never from one time: that time becomes the event
  u = await C.handle("/api/calendar/event", "POST", { id, occ: new Date(2026, 10, 24, 10, 30).getTime(), title: "Once", allDay: false, start: new Date(2026, 10, 24, 10, 30).getTime(), end: new Date(2026, 10, 24, 11, 30).getTime(), repeat: "none" });
  assert.equal(new Date(u.event.start).getDate(), 24);
  await C.handle("/api/calendar/event/delete", "POST", { id });
});

test("editing one day of an all-day monthly event keeps its first date", async () => {
  const r = await C.handle("/api/calendar/event", "POST", { title: "Rent", allDay: true, start: "2026-01-01", end: "2026-01-02", repeat: "monthly" });
  const id = r.event.id;
  const u = await C.handle("/api/calendar/event", "POST", { id, occ: new Date(2026, 10, 1).getTime(), title: "Rent due", allDay: true, start: "2026-11-01", end: "2026-11-02", repeat: "monthly" });
  assert.equal(u.event.start, "2026-01-01");
  assert.equal(u.event.end, "2026-01-02");
  const v = await C.handle("/api/calendar/event", "POST", { id, occ: new Date(2026, 10, 1).getTime(), title: "Rent due", allDay: true, start: "2026-11-03", end: "2026-11-04", repeat: "monthly" });
  assert.equal(v.event.start, "2026-01-03");
  await C.handle("/api/calendar/event/delete", "POST", { id });
});

test("an account event's moved series rewrites its EXDATEs with the new time", () => {
  const raw = ICS("FREQ=WEEKLY", "DTSTART;TZID=America/Los_Angeles:20261005T090000", "EXDATE;TZID=America/Los_Angeles:20261012T090000\r\n");
  const e = { title: "R", allDay: false, start: new Date(2026, 9, 5, 10).getTime(), end: new Date(2026, 9, 5, 11).getTime(), repeat: "weekly",
    ex: [new Date(2026, 9, 12, 10).getTime()], location: "", notes: "", reminder: null };
  const out = C._test.toIcs(e, raw);
  assert.match(out, /EXDATE;TZID=America\/Los_Angeles:20261012T100000/);
  assert.doesNotMatch(out, /20261012T090000/);
  // the title only: the server's EXDATE line stays as it was
  const same = C._test.toIcs({ ...e, start: new Date(2026, 9, 5, 9).getTime(), end: new Date(2026, 9, 5, 10).getTime(), title: "R2", ex: [new Date(2026, 9, 12, 9).getTime()] }, raw);
  assert.equal((same.match(/EXDATE/g) || []).length, 1);
  assert.match(same, /EXDATE;TZID=America\/Los_Angeles:20261012T090000/);
});

// notifications.mjs and friends keep timers running for the server's life: leave once the tests are done
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });
