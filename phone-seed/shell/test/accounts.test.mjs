// Checks for account sync (shell/accounts.mjs, dav.mjs, the dav hooks of contacts.mjs and calendar.mjs; board #82).
//   PHONE_TEST_DAV=http://127.0.0.1:5233 node --test shell/test/accounts.test.mjs
// Needs a Radicale with the users owner:secret and other:other and an empty store (port/tmp/ui/1106/dav/start.sh:
// PORT=5233 STORE=... start.sh fresh). Without PHONE_TEST_DAV only the offline checks run. Google is a stand-in: a token
// endpoint here and a proxy that takes "Bearer" tokens and passes the requests on to Radicale as owner.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "accounts-"));
process.env.HOME = path.join(TMP, "home");
process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
process.env.PHONE_ACCOUNTS_LOOPBACK = "1";
process.env.PHONE_PIN_FLAG = path.join(TMP, "pin-set");        // absent: no passcode, the secrets stay in the file
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
const DAV = process.env.PHONE_TEST_DAV || "";
const live = { skip: DAV ? false : "set PHONE_TEST_DAV to a Radicale (see the header)" };

// the Google stand-ins: listening before the module reads its endpoints
const tokens = { access: "tok-1", refreshOk: true, codes: [], refreshes: 0 };
const idToken = (email) => "x." + Buffer.from(JSON.stringify({ email })).toString("base64url") + ".y";
const gsrv = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  if (req.url === "/token") {
    const f = new URLSearchParams(body.toString());
    res.setHeader("Content-Type", "application/json");
    if (f.get("grant_type") === "authorization_code") {
      tokens.codes.push(Object.fromEntries(f));
      return res.end(JSON.stringify({ access_token: tokens.access, refresh_token: "ref-1", expires_in: 3600, id_token: idToken("owner@example.com") }));
    }
    tokens.refreshes++;
    if (!tokens.refreshOk) { res.statusCode = 400; return res.end(JSON.stringify({ error: "invalid_grant" })); }
    tokens.access = "tok-" + (tokens.refreshes + 1);
    return res.end(JSON.stringify({ access_token: tokens.access, expires_in: 3600 }));
  }
  // the DAV proxy: /g/... -> Radicale /..., only with the current access token
  if (req.headers.authorization !== "Bearer " + tokens.access) { res.statusCode = 401; return res.end(); }
  const r = await fetch(DAV + req.url.replace(/^\/g/, ""), { method: req.method, body: body.length ? body.toString().replaceAll("/g/owner/", "/owner/") : undefined,
    headers: { ...Object.fromEntries(Object.entries(req.headers).filter(([k]) => !["host", "authorization", "content-length", "connection"].includes(k))), Authorization: "Basic " + Buffer.from("owner:secret").toString("base64") } });
  const out = Buffer.from(await r.arrayBuffer());
  res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => !["content-length", "content-encoding", "transfer-encoding", "connection"].includes(k))));
  res.end(out.toString().replaceAll("<href>/owner/", "<href>/g/owner/").replace(/(<[\w:]*href>)\/owner\//g, "$1/g/owner/"));
});
await new Promise((ok) => gsrv.listen(0, "127.0.0.1", ok));
const GP = "http://127.0.0.1:" + gsrv.address().port;
process.env.PHONE_GOOGLE_AUTH = GP + "/auth";
process.env.PHONE_GOOGLE_TOKEN = GP + "/token";
process.env.PHONE_GOOGLE_CARDDAV = GP + "/g/owner/";
process.env.PHONE_GOOGLE_CALDAV = GP + "/g/owner/";

const A = await import("../accounts.mjs");
const C = await import("../contacts.mjs");
const K = await import("../calendar.mjs");
const R = await import("../reminders.mjs");
const post = (p, b) => A.handle(p, "POST", b);
const AU = "Basic " + Buffer.from("owner:secret").toString("base64");
const srv = (p, method, body, headers = {}) => fetch(DAV + p, { method, body, headers: { Authorization: AU, ...headers } });
const vcard = (uid, extra = "") => `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:Ada Lovelace\r\nN:Lovelace;Ada;;;\r\nTEL;TYPE=CELL:+15550100001\r\nTITLE:Countess\r\nURL:https://example.org/ada\r\nitem1.ADR;TYPE=HOME:;;12 St James Sq;London;;SW1;UK\r\nitem1.X-ABLabel:Home\r\n${extra}END:VCARD\r\n`;
const bookHref = "/owner/book/", calHref = "/owner/cal/";
const contact = (uid) => C.all().find((c) => c.uid === uid);

test("server addresses: https, or http on the home network", () => {
  const { checkUrl } = A._test;
  assert.ok(checkUrl("https://dav.example.com").url);
  assert.match(checkUrl("http://dav.example.com").error, /https/);
  assert.ok(checkUrl("http://192.168.1.20:5232").url);
  assert.ok(checkUrl("http://nas.local/dav").url);
  assert.equal(checkUrl("dav.example.com").url, "https://dav.example.com/");
});

test("the iCalendar writer keeps what the phone does not edit", () => {
  const { toIcs, parseIcs, repeatOf } = K._test;
  const raw = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//x//y//EN", "BEGIN:VEVENT", "UID:u1", "DTSTAMP:20261101T000000Z", "SUMMARY:Standup",
    "DTSTART;TZID=America/New_York:20261102T090000", "DTEND;TZID=America/New_York:20261102T091500", "RRULE:FREQ=WEEKLY;BYDAY=MO", "ATTENDEE;CN=Bo:mailto:bo@example.com",
    "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Not the event's notes", "TRIGGER:-PT10M", "END:VALARM", "END:VEVENT",
    "BEGIN:VEVENT", "UID:u1", "RECURRENCE-ID;TZID=America/New_York:20261109T090000", "SUMMARY:Standup (moved)", "DTSTART;TZID=America/New_York:20261109T100000",
    "DTEND;TZID=America/New_York:20261109T101500", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
  const evs = parseIcs(raw);
  const main = evs.find((e) => e.recur == null);
  assert.equal(main.alarm, 10);
  assert.equal(main.notes, "");                                    // the alarm's DESCRIPTION is not the event's
  assert.equal(main.over.length, 1);                               // the moved time is skipped by the series,
  assert.equal(main.ex.length, 0);                                 // kept apart from the EXDATEs (#148)
  assert.equal(repeatOf(main.rrule), "custom");
  assert.equal(repeatOf({ FREQ: "WEEKLY" }), "weekly");
  // a new title only: the time zone, the rule, the attendee, the alarm and the moved time stay as they were
  const out = toIcs({ ...main, title: "Daily standup", repeat: "custom", reminder: 10 }, raw);
  assert.match(out, /SUMMARY:Daily standup/);
  assert.match(out, /DTSTART;TZID=America\/New_York:20261102T090000/);
  assert.match(out, /ATTENDEE;CN=Bo/);
  assert.match(out, /TRIGGER:-PT10M/);
  assert.match(out, /RECURRENCE-ID/);
  assert.equal((out.match(/BEGIN:VEVENT/g) || []).length, 2);
  // a new reminder replaces the alarm; a new time bumps SEQUENCE
  const out2 = toIcs({ ...main, start: main.start + 3600000, end: main.end + 3600000, repeat: "custom", reminder: 30 }, raw);
  assert.match(out2, /TRIGGER:-PT30M/);
  assert.doesNotMatch(out2, /TRIGGER:-PT10M/);
  assert.match(out2, /SEQUENCE:1/);
  // long lines fold at 75 octets without splitting a character
  const long = toIcs({ title: "é".repeat(80), allDay: true, start: "2026-11-10", end: "2026-11-11", repeat: "none", reminder: null });
  for (const l of long.split("\r\n")) assert.ok(Buffer.byteLength(l) <= 75, l);
  assert.equal(parseIcs(long)[0].title, "é".repeat(80));
});

test("#1028 to-dos: the app's fields from a VTODO, and back with the rest kept", () => {
  const { fromTodo, toTodo } = R._test;
  const raw = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//x//y//EN", "BEGIN:VTODO", "UID:milk", "DTSTAMP:20261101T000000Z", "SUMMARY:Milk\\, eggs",
    "DESCRIPTION:Two litres\\nsemi-skimmed", "DUE;VALUE=DATE:20261110", "PRIORITY:1", "RRULE:FREQ=WEEKLY", "RELATED-TO:shopping-parent", "CATEGORIES:Errands",
    "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Not the notes", "TRIGGER:-PT15M", "END:VALARM", "END:VTODO", "END:VCALENDAR", ""].join("\r\n");
  const it = fromTodo(raw);
  assert.deepEqual({ title: it.title, notes: it.notes, due: it.due, dueTime: it.dueTime, priority: it.priority, done: it.done, uid: it.uid },
    { title: "Milk, eggs", notes: "Two litres\nsemi-skimmed", due: "2026-11-10", dueTime: null, priority: 3, done: false, uid: "milk" });
  // done on the phone: the status changes, the repeat, the parent, the category and the alarm stay
  const out = toTodo({ ...it, done: true, doneAt: Date.UTC(2026, 10, 9, 12) }, raw).replace(/\r\n /g, "");
  assert.match(out, /STATUS:COMPLETED/);
  assert.match(out, /COMPLETED:20261109T120000Z/);
  for (const kept of ["RRULE:FREQ=WEEKLY", "RELATED-TO:shopping-parent", "CATEGORIES:Errands", "TRIGGER:-PT15M", "SUMMARY:Milk\\, eggs", "PRIORITY:1"]) assert.ok(out.includes(kept), kept);
  assert.equal(fromTodo(out).done, true);
  // a time and a priority from the phone; a new one has what a server needs
  const fresh = toTodo({ title: "Call Mia", notes: "", due: "2026-11-12", dueTime: "17:30", priority: 2, flagged: true, done: false });
  assert.match(fresh, /BEGIN:VTODO/); assert.match(fresh, /UID:/); assert.match(fresh, /PRIORITY:5/); assert.match(fresh, /X-PHONE-FLAGGED:1/);
  const back = fromTodo(fresh);
  assert.deepEqual([back.due, back.dueTime, back.priority, back.flagged], ["2026-11-12", "17:30", 2, true]);
  assert.equal(fromTodo(raw.replace(/VTODO/g, "VEVENT")), null);
});

test("a wrong password is said when the account is added", live, async () => {
  for (const [p, kind] of [[bookHref, "card:addressbook"], [calHref, "c:calendar"]]) {
    await srv(p, "DELETE");
    const r = await srv(p, "MKCOL", `<?xml version="1.0"?><d:mkcol xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:set><d:prop><d:resourcetype><d:collection/><${kind}/></d:resourcetype><d:displayname>${p.includes("cal") ? "Family" : "Contacts"}</d:displayname></d:prop></d:set></d:mkcol>`, { "Content-Type": "application/xml" });
    assert.equal(r.status, 201);
  }
  const r = await post("/api/accounts/add", { url: DAV, user: "owner", pass: "wrong" });
  assert.equal(r.ok, false);
  assert.match(r.error, /user name and password/);
});

let acct;
test("adding an account brings its contacts and calendars", live, async () => {
  await srv(bookHref + "ada.vcf", "PUT", vcard("ada"), { "Content-Type": "text/vcard" });
  const r = await post("/api/accounts/add", { url: DAV, user: "owner", pass: "secret", name: "Home server" });
  assert.equal(r.ok, true, r.error);
  acct = r.account.id;
  assert.equal(JSON.stringify(await A.handle("/api/accounts", "GET")).includes("secret"), false);    // no password in the API
  await post("/api/accounts/sync", { id: acct });
  const ada = contact("ada");
  assert.ok(ada, "the server's contact is on the phone");
  assert.equal(ada.name, "Ada Lovelace");
  assert.equal(ada.sync.acct, acct);
  const cals = K.dav.calendars(acct);
  assert.deepEqual(cals.map((c) => c.name), ["Family"]);
  const g = await A.handle("/api/accounts", "GET");
  assert.equal(g.newContacts, acct);
  assert.equal(g.accounts[0].books[0].count, 1);
  assert.equal(fs.statSync(path.join(process.env.HOME, ".local/share/phone/accounts.json")).mode & 0o777, 0o600);
});

test("a change on the phone goes up and keeps the server's other fields", live, async () => {
  const ada = contact("ada");
  const r = await C.handle("/api/contacts/save", "POST", { contact: { ...ada, phones: [{ number: "+15550100009", type: "work" }] } });
  assert.equal(r.ok, true);
  assert.equal(contact("ada").sync.dirty, true);
  await post("/api/accounts/sync", { id: acct });
  const t = await (await srv(bookHref + "ada.vcf", "GET")).text();
  assert.match(t, /TEL;TYPE=WORK:\+15550100009/);
  assert.match(t, /TITLE:Countess/);
  assert.match(t, /URL:https:\/\/example.org\/ada/);
  assert.match(t, /item1\.ADR;TYPE=HOME:;;12 St James Sq;London/);       // structured address kept
  assert.equal(contact("ada").sync.dirty, false);
});

test("new and deleted contacts on the phone reach the server", live, async () => {
  const r = await C.handle("/api/contacts/save", "POST", { contact: { first: "Grace", last: "Hopper", phones: [{ number: "+15550100002", type: "mobile" }] } });
  await post("/api/accounts/sync", { id: acct });
  const g = C.all().find((c) => c.id === r.contact.id);
  assert.ok(g.sync && g.sync.href && g.sync.href.startsWith(bookHref), "the new contact went to the account");
  assert.equal((await srv(g.sync.href, "GET")).status, 200);
  await C.handle("/api/contacts/delete", "POST", { id: g.id });
  await post("/api/accounts/sync", { id: acct });
  assert.equal((await srv(g.sync.href, "GET")).status, 404);
});

test("changes on the server come down; both sides changed: the server wins", live, async () => {
  await srv(bookHref + "alan.vcf", "PUT", "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:alan\r\nFN:Alan Turing\r\nN:Turing;Alan;;;\r\nTEL:+15550100003\r\nEND:VCARD\r\n", { "Content-Type": "text/vcard" });
  await post("/api/accounts/sync", { id: acct });
  assert.ok(contact("alan"));
  // both sides
  const ada = contact("ada");
  await C.handle("/api/contacts/save", "POST", { contact: { ...ada, note: "phone side" } });
  await srv(bookHref + "ada.vcf", "PUT", vcard("ada", "NOTE:server side\r\n"), { "Content-Type": "text/vcard" });
  const before = (await A.handle("/api/accounts", "GET")).accounts[0];
  await post("/api/accounts/sync", { id: acct });
  assert.equal(contact("ada").note, "server side");
  assert.equal(A._test.db().accounts[0].last.conflicts, 1);
  assert.ok(before);
  // deleted on the server
  await srv(bookHref + "alan.vcf", "DELETE");
  await post("/api/accounts/sync", { id: acct });
  assert.equal(contact("alan"), undefined);
});

test("calendar events both ways, with what the phone does not edit kept", live, async () => {
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//t//EN", "BEGIN:VEVENT", "UID:standup", "DTSTAMP:20261101T000000Z", "SUMMARY:Standup",
    "DTSTART;TZID=America/New_York:20261102T090000", "DTEND;TZID=America/New_York:20261102T091500", "RRULE:FREQ=WEEKLY", "ATTENDEE;CN=Bo:mailto:bo@example.com",
    "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:x", "TRIGGER:-PT5M", "END:VALARM", "END:VEVENT",
    "BEGIN:VEVENT", "UID:standup", "RECURRENCE-ID;TZID=America/New_York:20261109T090000", "SUMMARY:Standup (moved)", "DTSTART;TZID=America/New_York:20261109T110000",
    "DTEND;TZID=America/New_York:20261109T111500", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
  assert.equal((await srv(calHref + "standup.ics", "PUT", ics, { "Content-Type": "text/calendar" })).status, 201);
  await post("/api/accounts/sync", { id: acct });
  const cal = K.dav.calendars(acct)[0];
  const evs = K._test.db().events.filter((e) => e.cal === cal.id);
  const main = evs.find((e) => !e.part), part = evs.find((e) => e.part);
  assert.equal(main.title, "Standup");
  assert.equal(main.repeat, "weekly");
  assert.equal(main.reminder, 5);
  assert.equal(part.title, "Standup (moved)");
  // the moved time shows once, read-only; the series skips it
  const occ = K._test.occurrences(Date.UTC(2026, 10, 9), Date.UTC(2026, 10, 10)).filter((o) => o.cal === cal.id);
  assert.deepEqual(occ.map((o) => [o.title, o.readonly]), [["Standup (moved)", true]]);
  // edit the title on the phone
  const r = await K.handle("/api/calendar/event", "POST", { id: main.id, cal: cal.id, title: "Team standup", allDay: false, start: main.start, end: main.end, repeat: "weekly", reminder: 5, location: "", notes: "" });
  assert.equal(r.ok, true, r.error);
  await post("/api/accounts/sync", { id: acct });
  const t = (await (await srv(calHref + "standup.ics", "GET")).text()).replace(/\r\n /g, "");
  assert.match(t, /SUMMARY:Team standup/);
  assert.match(t, /ATTENDEE;CN=Bo/);
  assert.match(t, /RECURRENCE-ID/);
  assert.match(t, /TZID=America\/New_York:20261102T090000/);
  // a new event, then deleted
  const n = await K.handle("/api/calendar/event", "POST", { cal: cal.id, title: "Dentist", allDay: false, start: Date.UTC(2026, 10, 12, 17), end: Date.UTC(2026, 10, 12, 18), repeat: "none", reminder: 30 });
  await post("/api/accounts/sync", { id: acct });
  const ne = K._test.db().events.find((e) => e.id === n.event.id);
  assert.ok(ne.sync.href && ne.sync.href.startsWith(calHref));
  const body = await (await srv(ne.sync.href, "GET")).text();
  assert.match(body, /SUMMARY:Dentist/);
  assert.match(body, /DTSTART:20261112T170000Z/);
  assert.match(body, /TRIGGER:-PT30M/);
  await K.handle("/api/calendar/event/delete", "POST", { id: ne.id });
  await post("/api/accounts/sync", { id: acct });
  assert.equal((await srv(ne.sync.href, "GET")).status, 404);
  // an account calendar is not deleted from the Calendar app
  assert.equal((await K.handle("/api/calendar/calendars", "POST", { action: "delete", id: cal.id })).ok, false);
});

test("#1028 reminders lists both ways, a calendar with to-dos is a list too", live, async () => {
  const todoHref = "/owner/todo/";
  await srv(todoHref, "DELETE");
  assert.equal((await srv(todoHref, "MKCOL", `<?xml version="1.0"?><d:mkcol xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Groceries</d:displayname><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set></d:prop></d:set></d:mkcol>`, { "Content-Type": "application/xml" })).status, 201);
  const todo = (uid, title, extra = "") => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//t//EN", "BEGIN:VTODO", "UID:" + uid, "DTSTAMP:20261101T000000Z", "SUMMARY:" + title, extra, "END:VTODO", "END:VCALENDAR", ""].filter(Boolean).join("\r\n");
  await srv(todoHref + "milk.ics", "PUT", todo("milk", "Milk", "DUE;VALUE=DATE:20261110\r\nPRIORITY:1\r\nRRULE:FREQ=WEEKLY\r\nCATEGORIES:Errands"), { "Content-Type": "text/calendar" });
  await srv(calHref + "plumber.ics", "PUT", todo("plumber", "Call the plumber"), { "Content-Type": "text/calendar" });
  await post("/api/accounts/sync", { id: acct });
  const lists = R.dav.lists(acct);
  assert.deepEqual(lists.map((l) => l.name).sort(), ["Family", "Groceries"]);
  const groc = lists.find((l) => l.name === "Groceries"), fam = lists.find((l) => l.name === "Family");
  const items = () => R._test.db().items;
  const milk = items().find((i) => i.list === groc.id);
  assert.deepEqual([milk.title, milk.due, milk.priority], ["Milk", "2026-11-10", 3]);
  assert.deepEqual(items().filter((i) => i.list === fam.id).map((i) => i.title), ["Call the plumber"]);
  // the calendar's events did not become reminders, nor the to-do an event
  assert.ok(!items().some((i) => /standup/i.test(i.title)));
  assert.ok(!K._test.db().events.some((e) => e.title === "Call the plumber"));
  // nothing changed: nothing comes down again (the other kind's objects are remembered, not fetched)
  await post("/api/accounts/sync", { id: acct });
  assert.equal(A._test.db().accounts.find((a) => a.id === acct).last.down, 0);
  // done on the phone
  assert.equal((await R.handle("/api/reminders/item/done", "POST", { id: milk.id, done: true })).ok, true);
  await post("/api/accounts/sync", { id: acct });
  const t = (await (await srv(todoHref + "milk.ics", "GET")).text()).replace(/\r\n /g, "");
  assert.match(t, /STATUS:COMPLETED/); assert.match(t, /RRULE:FREQ=WEEKLY/); assert.match(t, /CATEGORIES:Errands/);
  // new, then deleted
  const n = await R.handle("/api/reminders/item", "POST", { list: groc.id, title: "Bread", due: "2026-11-11", dueTime: "18:00" });
  await post("/api/accounts/sync", { id: acct });
  const nb = items().find((i) => i.id === n.item.id);
  assert.ok(nb.sync.href.startsWith(todoHref));
  assert.match(await (await srv(nb.sync.href, "GET")).text(), /SUMMARY:Bread/);
  await R.handle("/api/reminders/item/delete", "POST", { id: nb.id });
  await post("/api/accounts/sync", { id: acct });
  assert.equal((await srv(nb.sync.href, "GET")).status, 404);
  // changed on the server
  await srv(calHref + "plumber.ics", "PUT", todo("plumber", "Call the plumber about the sink"), { "Content-Type": "text/calendar" });
  await post("/api/accounts/sync", { id: acct });
  assert.ok(items().some((i) => i.title === "Call the plumber about the sink"));
  // a sync token the server forgot (Radicale: 403 valid-sync-token) means one full listing, not a sign-in problem
  const acc = A._test.db().accounts.find((x) => x.id === acct);
  for (const c of Object.values(acc.cols)) c.syncToken = "http://radicale.org/ns/sync/0000";
  await post("/api/accounts/sync", { id: acct });
  assert.equal(acc.error, null);
  assert.equal(acc.signin, false);
  assert.ok(Object.values(acc.cols).every((c) => c.canSync !== false && c.syncToken && !c.syncToken.endsWith("/0000")));
  // the API gives no server copy; an account's list cannot be deleted from the app
  assert.ok(!JSON.stringify(await R.handle("/api/reminders", "GET", {})).includes("BEGIN:VTODO"));
  assert.equal((await R.handle("/api/reminders/list", "POST", { action: "delete", id: groc.id })).ok, false);
  // Reminders off for the account: its lists leave the phone
  await post("/api/accounts/update", { id: acct, reminders: false });
  assert.equal(R.dav.lists(acct).length, 0);
  assert.ok(!items().some((i) => i.list === groc.id || i.list === fam.id));
});

test("removing an account keeps its contacts when asked, and takes its calendars", live, async () => {
  await post("/api/accounts/remove", { id: acct, keep: true });
  const ada = C.all().find((c) => c.uid === "ada");
  assert.ok(ada);
  assert.equal(ada.sync, undefined);
  assert.equal(K.dav.calendars(acct).length, 0);
  assert.equal((await A.handle("/api/accounts", "GET")).accounts.length, 0);
});

test("Google: sign-in with PKCE on a loopback listener, then sync with a refreshed token", live, async () => {
  assert.equal((await post("/api/accounts/google/start", {})).ok, false);          // no client yet
  assert.equal((await post("/api/accounts/google/client", { clientId: "test-client", clientSecret: "s" })).ok, true);
  const s = await post("/api/accounts/google/start", {});
  const u = new URL(s.url);
  assert.equal(u.origin + u.pathname, GP + "/auth");
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  const redirect = u.searchParams.get("redirect_uri");
  assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+$/);
  // a forged answer is turned away
  assert.equal((await fetch(redirect + "/?code=x&state=forged")).status, 400);
  const page = await (await fetch(redirect + "/?code=good-code&state=" + u.searchParams.get("state"))).text();
  assert.match(page, /Signed in/);
  assert.equal(tokens.codes[0].code, "good-code");
  assert.ok(tokens.codes[0].code_verifier.length >= 43);
  const g = A._test.db().accounts.find((a) => a.kind === "google");
  assert.equal(g.email, "owner@example.com");
  await post("/api/accounts/sync", { id: g.id });
  assert.equal(g.error, null, g.error);
  assert.ok(C.all().some((c) => c.sync && c.sync.acct === g.id && c.uid === "ada"));
  assert.equal(K.dav.calendars(g.id).length, 1);
  // the access token runs out: refreshed once, the sync goes on
  g.secret.exp = 0;
  await post("/api/accounts/sync", { id: g.id });
  assert.equal(tokens.refreshes, 1);
  assert.equal(g.error, null);
  // Google takes the sign-in back: the account says so
  g.secret.exp = 0; tokens.refreshOk = false;
  await post("/api/accounts/sync", { id: g.id });
  assert.equal((await A.handle("/api/accounts", "GET")).accounts.find((a) => a.id === g.id).signin, true);
  assert.equal(JSON.stringify(await A.handle("/api/accounts", "GET")).includes("ref-1"), false);
});

// #1029: the secrets in the Passwords vault (needs the passcode lane's secrets API in passwords.mjs)
const P = await import("../passwords.mjs").catch(() => ({}));
const vaultApi = { skip: !DAV ? live.skip : P.secrets ? false : "passwords.mjs has no secrets API yet (tmp/ui/1106/vault-secrets)" };
test("#1029 secrets: in the file while the vault is closed, moved in when it opens, waiting after a restart", vaultApi, async () => {
  const crypto = await import("node:crypto");
  const pepper = crypto.randomBytes(32), PIN = "482915";
  const kekFor = async (pc, salt) => (pc === PIN ? crypto.createHmac("sha256", pepper).update(salt).update(pc).digest() : null);
  const vfile = path.join(TMP, "vault.json");
  const init = () => P.init({ kekFor, isLocked: () => false, unlockedAt: () => 0, log: () => {}, now: () => Date.now(), file: vfile });
  init();
  fs.writeFileSync(process.env.PHONE_PIN_FLAG, "");                       // a passcode is set
  const fileAcct = (id) => JSON.parse(fs.readFileSync(A._test.file, "utf8")).accounts.find((a) => a.id === id);
  // added while the vault is closed (a restart, no passcode typed yet): the file holds it for now
  const r = await post("/api/accounts/add", { url: DAV, user: "owner", pass: "secret", name: "Vault test", contacts: false });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(fileAcct(r.account.id).secret, { pass: "secret" });
  // the first passcode opens the vault: the secret moves in and leaves the file
  assert.equal(await P.onPasscode(PIN), true);
  await new Promise((ok) => setTimeout(ok, 20));
  assert.equal(fileAcct(r.account.id).secret, undefined);
  assert.equal(fileAcct(r.account.id).vault, true);
  assert.deepEqual(P.secrets.get("accounts/" + r.account.id), { pass: "secret" });
  assert.ok(!fs.readFileSync(vfile, "utf8").includes('"pass"'));
  await post("/api/accounts/sync", { id: r.account.id });
  assert.equal(A._test.db().accounts.find((a) => a.id === r.account.id).error, null);
  // a restart: nothing to sign in with until the passcode, then sync goes on
  A._test.reload(); P._reset(); init();
  const g = await A.handle("/api/accounts", "GET");
  assert.equal(g.accounts.find((a) => a.id === r.account.id).waiting, true);
  assert.equal(JSON.stringify(g).includes('"secret"'), false);
  assert.equal((await A._test.syncAccount(A._test.db().accounts.find((a) => a.id === r.account.id))).waiting, true);
  await P.onPasscode(PIN);
  A._test.onVaultOpen();                                                   // (a real restart registers anew; _reset dropped it)
  const a2 = A._test.db().accounts.find((a) => a.id === r.account.id);
  assert.equal((await A.handle("/api/accounts", "GET")).accounts.find((a) => a.id === r.account.id).waiting, false);
  await post("/api/accounts/sync", { id: a2.id });
  assert.equal(a2.error, null);
  // removed while closed: a tombstone, the slot cleared at the next open
  A._test.reload(); P._reset(); init();
  await post("/api/accounts/remove", { id: r.account.id });
  assert.deepEqual(A._test.db().vaultGone, [r.account.id]);
  await P.onPasscode(PIN);
  A._test.onVaultOpen();
  assert.deepEqual(A._test.db().vaultGone, []);
  assert.equal(P.secrets.get("accounts/" + r.account.id), null);
  // the passcode turned off: a vault secret comes back to the file (the vault will not open after a restart)
  const r3 = await post("/api/accounts/add", { url: DAV, user: "owner", pass: "secret", name: "Vault test 2", contacts: false });
  assert.equal(fileAcct(r3.account.id).vault, true);
  fs.rmSync(process.env.PHONE_PIN_FLAG);
  A._test.vaultCheck();
  assert.deepEqual(fileAcct(r3.account.id).secret, { pass: "secret" });
  assert.equal(P.secrets.get("accounts/" + r3.account.id), null);
});

test.after(() => { gsrv.close(); fs.rmSync(TMP, { recursive: true, force: true }); setTimeout(() => process.exit(), 100); });
