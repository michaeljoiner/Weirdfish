// Reminders (ui lane, board #57, issue #984; docs/APPS.md "Reminders app"): lists of things to do, each with an
// optional due date (and time), a flag, a priority and notes. A due one notifies at its time, also on a suspended phone:
// its wake-up goes through wakeups.mjs to phone-alarmd, as the calendar's reminders do.
//   GET  /api/reminders                          -> {ok, lists:[{id, name, color}], items:[...]}
//   POST /api/reminders/item {id?, list, title, notes?, due?, dueTime?, flagged?, priority?}  -> {ok, item}
//        due: "YYYY-MM-DD" or null; dueTime: "HH:MM" or null (a date with no time notifies at 9:00)
//   POST /api/reminders/item/done {id, done}     -> {ok, item}
//   POST /api/reminders/item/delete {id}
//   POST /api/reminders/list {action:"add"|"update"|"delete", id?, name?, color?}
//   event {type:"reminders"} on every change. The POSTs answer {ok:false, code:"locked"} while the phone is locked.
// Data: ~/.local/share/phone/reminders.json.
// Lists of an account (Settings > Accounts, issue #1028) sync over CalDAV as VTODOs (shell/accounts.mjs drives it,
// through `dav` below): a list {kind:"dav", acct, href, readonly, account}, its items carry sync {href, etag, raw, uid,
// dirty}, deletions wait in db.gone. Title, notes, due date and time, done, priority and the flag are the phone's; the
// rest of the server's copy (repeats, subtasks, alarms, categories) is written back as it was (shell/ical.mjs rewrite).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR, readJSON, broadcast } from "./util.mjs";
import { notify } from "./notifications.mjs";
import * as wakeups from "./wakeups.mjs";
import { lockRefusal } from "./lockstate.mjs";
import * as ical from "./ical.mjs";
import { rawStore } from "./rawstore.mjs";
import { writeFileAtomic } from "./util.mjs";

const FILE = path.join(STATE_DIR, "reminders.json");
const COLORS = ["#0A84FF", "#FF9F0A", "#30D158", "#FF375F", "#BF5AF2", "#64D2FF", "#FFD60A", "#AC8E68"];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/, TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const newId = () => crypto.randomBytes(6).toString("hex");
function load() {
  const d = readJSON(FILE, {});
  return { lists: Array.isArray(d.lists) && d.lists.length ? d.lists : [{ id: "inbox", name: "Reminders", color: COLORS[0] }],
    items: Array.isArray(d.items) ? d.items : [], notified: Array.isArray(d.notified) ? d.notified : [], gone: Array.isArray(d.gone) ? d.gone : [] };
}
let db = load();
// the servers' copies of account reminders, one side file per list (rawstore.mjs, #133 item 11); the old layout's file is kept once
const raws = rawStore(path.join(STATE_DIR, "reminders-raw"), (it) => it.list);
if (raws.fill(db.items) && !fs.existsSync(FILE + ".before-raw-split")) { try { fs.copyFileSync(FILE, FILE + ".before-raw-split"); } catch { /* none to keep */ } }
// a whole file or the old one, never half (a full disk, a crash mid-write); no indent (#133)
const save = () => { try { raws.save(db.items, (items) => writeFileAtomic(FILE, JSON.stringify({ ...db, items }))); } catch (e) { console.log("reminders: save failed: " + e.message); } };
const changed = () => { save(); schedule(); broadcast({ type: "reminders" }); };

export const dueAt = (it) => {
  if (!it.due || !DATE_RE.test(it.due)) return null;
  const [y, m, d] = it.due.split("-").map(Number);
  const [h, mi] = TIME_RE.test(it.dueTime || "") ? it.dueTime.split(":").map(Number) : [9, 0];
  return new Date(y, m - 1, d, h, mi).getTime();
};
const key = (it) => it.id + "|" + dueAt(it);

// ---- notifications at the due time ----
let backup = 0;
function schedule() {
  const now = Date.now();
  const up = db.items.filter((it) => !it.done && dueAt(it) && dueAt(it) > now - 120000 && dueAt(it) < now + 7 * 86400000 && !db.notified.includes(key(it)))
    .sort((a, b) => dueAt(a) - dueAt(b)).slice(0, 30);
  wakeups.set("reminders", up.map((it) => ({ id: key(it), at: dueAt(it), label: it.title })));
  clearTimeout(backup);
  if (up.length) backup = setTimeout(() => due(up.filter((it) => dueAt(it) <= Date.now() + 1000).map(key)), Math.max(1000, Math.min(dueAt(up[0]) - now, 0x7fffffff)));
}
async function due(keys) {
  const want = new Set(keys);
  for (const it of db.items) {
    const k = key(it);
    if (it.done || !want.has(k) || db.notified.includes(k) || dueAt(it) > Date.now() + 60000) continue;     // never early
    db.notified.push(k);
    const list = db.lists.find((l) => l.id === it.list);
    await notify({ app: "Reminders", desktopEntry: "phone-reminders", icon: "/apps/reminders/icon.png", title: it.title,
      body: (it.notes ? it.notes.split("\n")[0].slice(0, 120) + "\n" : "") + (list ? list.name : ""), tag: "rem-" + it.id,
      navigate: { view: "app", app: "reminders" } }).catch(() => {});
  }
  db.notified = db.notified.slice(-300);
  save(); schedule();
}
wakeups.onDue("reminders", due);
setTimeout(schedule, 6000);

// ---- account lists (CalDAV VTODO; shell/accounts.mjs) ----
const listOf = (it) => db.lists.find((l) => l.id === it.list);
const readonly = (it) => !!(listOf(it) || {}).readonly;
let syncHook = null;
function touch(it) {
  const l = listOf(it);
  if (l && l.kind === "dav") { it.sync = { ...(it.sync || {}), dirty: true }; if (syncHook) try { syncHook("reminders"); } catch { /* the next timer */ } }
}
function tomb(it, listId) {
  const l = db.lists.find((x) => x.id === listId);
  if (it.sync && it.sync.href && l && l.kind === "dav") { db.gone.push({ acct: l.acct, list: l.id, href: it.sync.href, etag: it.sync.etag || null }); if (syncHook) try { syncHook("reminders"); } catch { /* the next timer */ } }
}
// iCalendar PRIORITY 1 (highest) to 9; the app's 3 High, 2 Medium, 1 Low (as Apple maps them: 1, 5, 9)
const PRI_OUT = [0, 9, 5, 1];
const priIn = (n) => (!n ? 0 : n <= 4 ? 3 : n === 5 ? 2 : 1);
// a VTODO as the app's fields
export function fromTodo(raw) {
  const P = ical.props(raw, "VTODO");
  if (!P.length) return null;
  const v = (n) => P.find((x) => x.name === n);
  const it = { title: ical.unesc((v("SUMMARY") || {}).value || "").slice(0, 300) || "Reminder", notes: ical.unesc((v("DESCRIPTION") || {}).value || "").slice(0, 4000),
    due: null, dueTime: null, priority: priIn(Number((v("PRIORITY") || {}).value) || 0), flagged: ((v("X-PHONE-FLAGGED") || {}).value || "") === "1",
    done: /^COMPLETED$/i.test((v("STATUS") || {}).value || "") || !!v("COMPLETED"), uid: ((v("UID") || {}).value || "").slice(0, 200) || null };
  const d = v("DUE") || v("DTSTART");
  const m = d && /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(d.value.trim());
  if (m) {
    if (!m[4]) it.due = `${m[1]}-${m[2]}-${m[3]}`;
    else {
      // a time in UTC or a zone shows in the phone's time; a floating one as written
      let t = new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
      if (m[7]) t = new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
      else { const z = /TZID=([^;:]+)/.exec(d.params); if (z) { try { const f = new Intl.DateTimeFormat("en-US", { timeZone: z[1].replace(/"/g, ""), hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
        const guess = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]); const p2 = Object.fromEntries(f.formatToParts(new Date(guess)).map((x) => [x.type, x.value]));
        t = new Date(guess - (Date.UTC(+p2.year, p2.month - 1, +p2.day, +p2.hour % 24, +p2.minute, +p2.second) - guess)); } catch { /* the phone's zone */ } } }
      const pad = (n) => String(n).padStart(2, "0");
      it.due = t.getFullYear() + "-" + pad(t.getMonth() + 1) + "-" + pad(t.getDate());
      it.dueTime = pad(t.getHours()) + ":" + pad(t.getMinutes());
    }
  }
  const c = v("COMPLETED");
  if (it.done) { const cm = c && /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(c.value); it.doneAt = cm ? Date.UTC(+cm[1], cm[2] - 1, +cm[3], +cm[4], +cm[5], +cm[6]) : Date.now(); }
  return it;
}
// the app's item as a VTODO; with the server's copy only what changed is rewritten
export function toTodo(it, raw) {
  const pad = (n) => String(n).padStart(2, "0");
  const dueLine = () => {
    if (!it.due) return [];
    if (!it.dueTime) return ["DUE;VALUE=DATE:" + it.due.replace(/-/g, "")];
    const [y, mo, d] = it.due.split("-").map(Number), [h, mi] = it.dueTime.split(":").map(Number);
    return ["DUE:" + ical.stamp(new Date(y, mo - 1, d, h, mi).getTime())];
  };
  const doneLines = () => (it.done ? ["STATUS:COMPLETED", "COMPLETED:" + ical.stamp(it.doneAt || Date.now()), "PERCENT-COMPLETE:100"] : ["STATUS:NEEDS-ACTION"]);
  const groups = {
    title: [["SUMMARY"], () => ["SUMMARY:" + ical.esc(it.title)]],
    notes: [["DESCRIPTION"], () => (it.notes ? ["DESCRIPTION:" + ical.esc(it.notes)] : [])],
    due: [["DUE", "DTSTART", "DURATION"], dueLine],
    done: [["STATUS", "COMPLETED", "PERCENT-COMPLETE"], doneLines],
    priority: [["PRIORITY"], () => (it.priority ? ["PRIORITY:" + PRI_OUT[it.priority]] : [])],
    flagged: [["X-PHONE-FLAGGED"], () => (it.flagged ? ["X-PHONE-FLAGGED:1"] : [])],
  };
  const old = raw ? fromTodo(raw) : null;
  if (!old) {
    const uid = (it.sync && it.sync.uid) || crypto.randomUUID();
    const L = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//OnePlus 10T phone//Reminders//EN", "BEGIN:VTODO", "UID:" + uid, "DTSTAMP:" + ical.stamp(Date.now()),
      "CREATED:" + ical.stamp(it.created || Date.now())];
    for (const [, make] of Object.values(groups)) L.push(...make());
    L.push("END:VTODO", "END:VCALENDAR");
    return L.map(ical.foldLine).join("\r\n") + "\r\n";
  }
  const ch = new Set();
  if (old.title !== it.title) ch.add("title");
  if ((old.notes || "") !== (it.notes || "")) ch.add("notes");
  if ((old.due || null) !== (it.due || null) || (old.dueTime || null) !== (it.dueTime || null)) ch.add("due");
  if (!!old.done !== !!it.done) ch.add("done");
  if ((old.priority || 0) !== (it.priority || 0)) ch.add("priority");
  if (!!old.flagged !== !!it.flagged) ch.add("flagged");
  const drop = new Set(), add = [];
  for (const g of ch) { const [names, make] = groups[g]; names.forEach((n) => drop.add(n)); add.push(...make()); }
  return ical.rewrite(raw, "VTODO", drop, add);
}
const HEX = /^#[0-9a-f]{6}$/i;
export const dav = {
  onChange(fn) { syncHook = fn; },
  lists: (acct) => db.lists.filter((l) => l.kind === "dav" && l.acct === acct),
  setLists(acct, cols) {
    const mine = dav.lists(acct), seen = new Set();
    for (const col of cols) {
      seen.add(col.href);
      let l = mine.find((x) => x.href === col.href);
      if (!l) { l = { id: newId(), name: "", color: HEX.test(col.color || "") ? col.color : COLORS[db.lists.length % COLORS.length], kind: "dav", acct, href: col.href }; db.lists.push(l); }
      if (!l.nameSet) l.name = String(col.name || "Reminders").slice(0, 60);
      l.readonly = !!col.readonly;
      l.account = col.account || l.account || "";
    }
    for (const l of mine) if (!seen.has(l.href)) dav.dropList(l.id);
    return dav.lists(acct);
  },
  dropList(id) { raws.mark(id); db.lists = db.lists.filter((l) => l.id !== id); db.items = db.items.filter((x) => x.list !== id); db.gone = db.gone.filter((t) => t.list !== id); },
  dropAccount(acct) { for (const l of dav.lists(acct)) dav.dropList(l.id); db.gone = db.gone.filter((t) => t.acct !== acct); dav.commit(); },
  index(listId) { const m = new Map(); for (const it of db.items) if (it.list === listId && it.sync && it.sync.href) m.set(it.sync.href, { etag: it.sync.etag, dirty: !!it.sync.dirty, id: it.id }); return m; },
  apply(listId, href, etag, raw) {
    const x = fromTodo(raw);
    if (!x) return;
    let it = db.items.find((i) => i.list === listId && i.sync && i.sync.href === href);
    if (!it) { if (db.items.length >= 20000) throw new Error("too many reminders"); it = { id: newId(), created: Date.now(), list: listId }; db.items.push(it); }
    const { uid, ...fields } = x;
    Object.assign(it, fields);
    if (!it.done) it.doneAt = null;
    it.sync = { href, etag: etag || null, raw: String(raw).slice(0, 200000), uid, dirty: false };
    raws.mark(listId);
  },
  removeHref(listId, href) { db.items = db.items.filter((i) => !(i.list === listId && i.sync && i.sync.href === href)); },
  dirty: (listId) => db.items.filter((i) => i.list === listId && i.sync && i.sync.dirty),
  done(id, href, etag, raw) {
    const it = db.items.find((x) => x.id === id);
    if (!it) return;
    const m = /^UID:(.+)$/m.exec(String(raw).replace(/\r/g, ""));
    it.sync = { ...it.sync, href, etag: etag || null, raw: String(raw).slice(0, 200000), uid: (it.sync && it.sync.uid) || (m ? m[1].trim() : null), dirty: false };
    raws.mark(it.list);
  },
  tombs: (acct) => db.gone.filter((t) => t.acct === acct),
  forget(t) { db.gone = db.gone.filter((x) => x !== t); },
  toTodo: (it) => toTodo(it, it.sync && it.sync.raw),
  commit() { changed(); },
};

// ---- routes ----
export const _test = { fromTodo, toTodo, db: () => db };
export async function handle(p, method, b) {
  if (p !== "/api/reminders" && !p.startsWith("/api/reminders/")) return undefined;
  // items without the server's copy (sync.raw): the app needs whether it syncs, not the object
  if (p === "/api/reminders") return method === "POST" ? undefined : { ok: true, lists: db.lists, items: db.items.map((it) => (it.sync ? { ...it, sync: { href: it.sync.href, dirty: !!it.sync.dirty } } : it)) };
  if (method !== "POST") return undefined;
  { const no = lockRefusal(); if (no) return no; }          // no changes on a locked phone (shell/lockstate.mjs)
  if (p === "/api/reminders/item") {
    const old = b.id ? db.items.find((x) => x.id === b.id) : null;
    if (b.id && !old) return { ok: false, error: "no such reminder" };
    const title = String(b.title ?? (old ? old.title : "")).trim().slice(0, 300);
    if (!title) return { ok: false, error: "A reminder needs a title" };
    if (old && readonly(old)) return { ok: false, error: "This list is read-only on its server" };
    const it = old || { id: newId(), created: Date.now(), done: false };
    const was = it.list;
    it.title = title;
    it.list = db.lists.some((l) => l.id === b.list && !l.readonly) ? b.list : it.list || db.lists.find((l) => !l.readonly).id;
    if (old && was !== it.list && it.sync) { tomb(it, was); delete it.sync; }        // moved out of an account's list
    if (b.notes !== undefined) it.notes = String(b.notes || "").slice(0, 4000);
    if (b.due !== undefined) it.due = DATE_RE.test(b.due || "") ? b.due : null;
    if (b.dueTime !== undefined) it.dueTime = it.due && TIME_RE.test(b.dueTime || "") ? b.dueTime : null;
    if (b.flagged !== undefined) it.flagged = !!b.flagged;
    if (b.priority !== undefined) it.priority = Math.max(0, Math.min(3, Number(b.priority) || 0));
    if (!old) db.items.push(it);
    touch(it);
    changed();
    return { ok: true, item: it };
  }
  if (p === "/api/reminders/item/done") {
    const it = db.items.find((x) => x.id === b.id);
    if (!it) return { ok: false, error: "no such reminder" };
    if (readonly(it)) return { ok: false, error: "This list is read-only on its server" };
    it.done = !!b.done; it.doneAt = it.done ? Date.now() : null;
    touch(it);
    changed();
    return { ok: true, item: it };
  }
  if (p === "/api/reminders/item/delete") {
    const it = db.items.find((x) => x.id === b.id);
    if (!it) return { ok: false, error: "no such reminder" };
    if (readonly(it)) return { ok: false, error: "This list is read-only on its server" };
    tomb(it, it.list);
    db.items = db.items.filter((x) => x !== it);
    changed();
    return { ok: true };
  }
  if (p === "/api/reminders/list") {
    if (b.action === "add") {
      const l = { id: newId(), name: String(b.name || "List").trim().slice(0, 60) || "List", color: COLORS.includes(b.color) ? b.color : COLORS[db.lists.length % COLORS.length] };
      db.lists.push(l); changed();
      return { ok: true, list: l, lists: db.lists };
    }
    const l = db.lists.find((x) => x.id === b.id);
    if (!l) return { ok: false, error: "no such list" };
    if (b.action === "delete") {
      if (l.kind === "dav") return { ok: false, error: "This list comes from an account: turn off Reminders for it in Settings > Accounts" };
      if (db.lists.filter((x) => x.kind !== "dav").length === 1) return { ok: false, error: "Keep at least one list" };
      db.lists = db.lists.filter((x) => x !== l);
      db.items = db.items.filter((x) => x.list !== l.id);
    } else {
      if (typeof b.name === "string" && b.name.trim()) l.name = b.name.trim().slice(0, 60);
      if (COLORS.includes(b.color)) l.color = b.color;
    }
    changed();
    return { ok: true, lists: db.lists };
  }
  return undefined;
}
