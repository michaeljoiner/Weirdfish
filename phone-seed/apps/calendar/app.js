// Calendar (ui lane, board #65; server side shell/calendar.mjs, docs/APPS.md "Calendar app"). Month (a grid with dots,
// the chosen day's events under it), Week (a day strip and the week's agenda) and Day (all-day events and an hour grid
// with a now line). Swipe sideways or use the arrows for the previous or next month, week or day; Today comes back.
// Events open in a sheet; the editor is a sheet with title, place, all day, start and end, repeat, reminder, calendar
// and notes. The calendars sheet shows or hides each calendar and adds your own or a subscription (an .ics link).
// Nothing polls: the view reloads on the server's `calendar` event, when the app comes back to the front and at
// midnight while it is open.

const { api, el, sheet, actions, toast, haptic, prompt, confirm } = window.PK;
const post = (p, body) => api(p, { body });
const $ = (id) => document.getElementById(id);
const DAY = 86400000;
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
const parseYmd = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const hm = (ms) => PK.time(new Date(ms));
const WEEKDAYS = ["S", "M", "T", "W", "T", "F", "S"];
const REPEAT = [["none", "Never"], ["daily", "Every day"], ["weekdays", "Every weekday"], ["weekly", "Every week"], ["monthly", "Every month"], ["yearly", "Every year"]];
const REMIND = [[null, "None"], [0, "At the time"], [5, "5 minutes before"], [15, "15 minutes before"], [30, "30 minutes before"], [60, "1 hour before"], [1440, "1 day before"]];

const S = { mode: "month", sel: startOfDay(new Date()), events: [], range: null, calendars: [] };
let deepEvent = null;      // a search deep link's event, opened at the first render that has it (end of file)
try { const m = localStorage.getItem("cal.mode"); if (["month", "week", "day"].includes(m)) S.mode = m; } catch { /* no storage */ }

// ---- data ----
function rangeFor() {
  const d = S.sel;
  if (S.mode === "month") { const first = new Date(d.getFullYear(), d.getMonth(), 1); const from = addDays(first, -first.getDay()); return [from, addDays(from, 42)]; }
  if (S.mode === "week") { const from = addDays(d, -d.getDay()); return [from, addDays(from, 7)]; }
  const from = addDays(d, -d.getDay()); return [from, addDays(from, 7)];        // day view: its week, for the strip dots
}
let loadSeq = 0;
async function load() {
  const [from, to] = rangeFor(), seq = ++loadSeq;
  try {
    const [r, c] = await Promise.all([api("/api/calendar/events?from=" + from.getTime() + "&to=" + to.getTime()), S.calendars.length ? null : api("/api/calendar/calendars")]);
    if (seq !== loadSeq) return;
    S.events = r.events || [];
    if (c) S.calendars = c.calendars || [];
  } catch (e) { if (seq === loadSeq) toast("Couldn't load the calendar. Try again"); }
  render();
}
// occurrences touching a day (all-day ones by date, timed ones by overlap). The day ends at the next midnight, not
// 24 h on (#148: on the autumn clock change that is 23:00, and a 23:15 event showed on no day).
function onDay(d) {
  const a = startOfDay(d).getTime(), b = addDays(d, 1).getTime(), key = ymd(d);
  return S.events.filter((e) => e.allDay ? e.start <= key && e.end > key : e.start < b && e.end > a);
}

// ---- header ----
function header() {
  const d = S.sel;
  const month = d.toLocaleDateString([], { month: "long" });
  const t = $("title");
  t.textContent = S.mode === "day" ? d.toLocaleDateString([], { weekday: "long" }) : month;
  const small = el("small", { text: S.mode === "day" ? d.toLocaleDateString([], { month: "short", day: "numeric" }) : String(d.getFullYear()) });
  t.append(small);
  $("navtitle").textContent = month + " " + d.getFullYear();
  for (const b of $("mode").children) { const on = b.dataset.v === S.mode; b.classList.toggle("pk-on", on); b.setAttribute("aria-selected", on); }
}

// ---- views ----
function eventRow(e, day) {
  const b = el("button", { class: "ev", style: "--c:" + e.color, onclick: () => details(e) });
  const t = e.allDay ? "All day" : sameDay(new Date(e.start), day) ? hm(e.start) + "\n" + hm(e.end) : sameDay(new Date(e.end), day) ? "Until\n" + hm(e.end) : "All day";
  const tt = el("span", { class: "t" }); tt.style.whiteSpace = "pre-line"; tt.textContent = t;
  b.append(el("span", { class: "bar" }), tt, el("span", { class: "m" }, el("b", { text: e.title }), e.location ? el("span", { text: e.location }) : null));
  return b;
}
function dayList(d, host, showHead) {
  const evs = onDay(d), today = sameDay(d, new Date());
  if (showHead) host.append(el("div", { class: "day-h" + (today ? " today" : ""), text: (today ? "Today, " : "") + d.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }) }));
  const g = el("div", { class: "pk-group" });
  if (!evs.length) g.append(el("div", { class: "none", text: showHead === "week" ? "Nothing" : "No events" }));
  for (const e of evs) g.append(eventRow(e, d));
  host.append(g);
}
function monthView(v) {
  const d = S.sel, first = new Date(d.getFullYear(), d.getMonth(), 1), from = addDays(first, -first.getDay()), today = new Date();
  v.append(el("div", { class: "wk-h" }, ...WEEKDAYS.map((w) => el("span", { text: w }))));
  const grid = el("div", { class: "mgrid", role: "grid" });
  const weeks = Math.ceil((first.getDay() + new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()) / 7);
  for (let i = 0; i < weeks * 7; i++) {
    const day = addDays(from, i), evs = onDay(day);
    const c = el("button", { class: "mcell" + (day.getMonth() !== d.getMonth() ? " out" : "") + (sameDay(day, today) ? " today" : "") + (sameDay(day, d) ? " sel" : ""),
      "aria-label": day.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }) + (evs.length ? ", " + evs.length + (evs.length === 1 ? " event" : " events") : ""),
      onclick: () => { haptic("click"); if (day.getMonth() !== d.getMonth()) { S.sel = day; load(); } else { S.sel = day; render(); } } });
    const dots = el("span", { class: "dots" });
    for (const e of evs.slice(0, 3)) dots.append(el("i", { style: "--c:" + e.color }));
    c.append(el("span", { class: "n", text: String(day.getDate()) }), dots);
    grid.append(c);
  }
  v.append(grid);
  dayList(d, v, true);
}
function strip(v, onPick) {
  const d = S.sel, from = addDays(d, -d.getDay()), today = new Date();
  const s = el("div", { class: "strip" });
  for (let i = 0; i < 7; i++) {
    const day = addDays(from, i);
    const b = el("button", { class: (sameDay(day, today) ? "today " : "") + (sameDay(day, d) ? "sel " : "") + (onDay(day).length ? "has" : ""),
      "aria-label": day.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }), onclick: () => { haptic("click"); S.sel = day; onPick(day); } });
    b.append(el("span", { class: "w", text: day.toLocaleDateString([], { weekday: "short" }).slice(0, 3) }), el("span", { class: "n", text: String(day.getDate()) }), el("span", { class: "dot" }));
    s.append(b);
  }
  v.append(s);
}
function weekView(v) {
  strip(v, () => { S.mode = "day"; remember(); render(); });
  const from = addDays(S.sel, -S.sel.getDay());
  for (let i = 0; i < 7; i++) dayList(addDays(from, i), v, "week");
}
function dayView(v) {
  strip(v, () => render());
  const d = S.sel, evs = onDay(d), day0 = startOfDay(d).getTime(), dayEnd = addDays(d, 1).getTime();
  const all = evs.filter((e) => e.allDay || e.start < day0 && e.end > dayEnd);
  if (all.length) v.append(el("div", { class: "allday" }, ...all.map((e) => el("button", { style: "--c:" + e.color, text: e.title, onclick: () => details(e) }))));
  const hours = el("div", { class: "hours" });
  const HH = HOUR_PX;
  for (let h = 0; h < 24; h++) hours.append(el("div", { class: "h" }, el("span", { text: h === 0 ? "" : PK.is24() ? String(h).padStart(2, "0") + ":00" : new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: "numeric" }) })));
  // timed events as blocks; overlapping ones share the width side by side. Placed by the clock on the wall, so a
  // 23- or 25-hour day still fills the 24 rows (the end of the day is row 24).
  const hourOf = (ms) => { if (ms >= dayEnd) return 24; const t = new Date(ms); return t.getHours() + t.getMinutes() / 60; };
  const timed = evs.filter((e) => !all.includes(e)).map((e) => ({ e, a: Math.max(e.start, day0), b: Math.min(e.end, dayEnd) })).sort((x, y) => x.a - y.a || y.b - x.b);
  const cols = [];
  for (const t of timed) { let c = cols.findIndex((end) => end <= t.a); if (c < 0) { c = cols.length; cols.push(0); } cols[c] = t.b; t.col = c; }
  for (const t of timed) {
    const n = Math.max(1, timed.filter((u) => u.a < t.b && u.b > t.a).reduce((m, u) => Math.max(m, u.col + 1), 0));
    const top = hourOf(t.a) * HH, h = Math.max(22, (Math.max(hourOf(t.b), hourOf(t.a)) - hourOf(t.a)) * HH - 2);
    const blk = el("button", { class: "blk", style: `--c:${t.e.color};top:${top}px;height:${h}px;left:calc(${(t.col / n) * 100}% + 2px);width:calc(${100 / n}% - 4px)`, onclick: () => details(t.e) },
      el("b", { text: t.e.title }), h > 34 ? el("span", { text: hm(t.e.start) + (t.e.location ? ", " + t.e.location : "") }) : null);
    hours.append(blk);
  }
  // the now line, moved every 30 s while it is on screen (#148: it was drawn once and stayed there)
  nowLine = null;
  if (sameDay(d, new Date())) { nowLine = el("div", { class: "now" }); hours.append(nowLine); placeNow(); }
  v.append(hours);
  // start the grid near the first event or the current hour
  const firstH = timed.length ? new Date(timed[0].a).getHours() : sameDay(d, new Date()) ? new Date().getHours() : 8;
  requestAnimationFrame(() => { v.scrollTop = Math.max(0, hours.offsetTop + (firstH - 1) * HH); });
}
let nowLine = null;
const HOUR_PX = 48;      // one hour of the day view's grid
const placeNow = () => { if (!nowLine || !nowLine.isConnected) return; const n = new Date(); nowLine.style.top = (n.getHours() + n.getMinutes() / 60) * HOUR_PX + "px"; };
setInterval(() => { if (!document.hidden) placeNow(); }, 30000);
function render() {
  if (deepEvent) {
    const e = S.events.find((x) => x.id === deepEvent.id && (!deepEvent.occ || x.occ === deepEvent.occ));
    if (e || Date.now() > deepEvent.until) { deepEvent = null; if (e) setTimeout(() => details(e), 0); }
  }
  header();
  const v = $("view");
  v.textContent = "";
  ({ month: monthView, week: weekView, day: dayView })[S.mode](v);
}
const remember = () => { try { localStorage.setItem("cal.mode", S.mode); } catch { /* no storage */ } };

// ---- moving in time ----
function step(dir) {
  haptic("click");
  const d = S.sel;
  S.sel = S.mode === "month" ? new Date(d.getFullYear(), d.getMonth() + dir, Math.min(d.getDate(), new Date(d.getFullYear(), d.getMonth() + dir + 1, 0).getDate()))
    : addDays(d, S.mode === "week" ? 7 * dir : dir);
  load();
}
$("prev").onclick = () => step(-1);
$("next").onclick = () => step(1);
$("today").onclick = () => { haptic("click"); S.sel = startOfDay(new Date()); load(); };
for (const b of $("mode").children) b.onclick = () => { if (S.mode === b.dataset.v) return; haptic("click"); S.mode = b.dataset.v; remember(); load(); };
// a sideways swipe on the view: next or previous (the left edge stays the system's Back)
(() => {
  let x0 = null, y0 = 0, t0 = 0;
  const v = $("view");
  v.addEventListener("touchstart", (e) => { const t = e.touches[0]; if (t.clientX < 24) return; x0 = t.clientX; y0 = t.clientY; t0 = performance.now(); }, { passive: true });
  v.addEventListener("touchend", (e) => {
    if (x0 == null) return;
    const t = e.changedTouches[0], dx = t.clientX - x0, dy = t.clientY - y0;
    x0 = null;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && performance.now() - t0 < 700) step(dx < 0 ? 1 : -1);
  }, { passive: true });
})();

// ---- an event ----
const calOf = (id) => S.calendars.find((c) => c.id === id) || { name: "Calendar", color: "#888" };
function whenText(e) {
  if (e.allDay) {
    const a = parseYmd(e.start), b = addDays(parseYmd(e.end), -1);
    return sameDay(a, b) ? a.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }) + ", all day"
      : a.toLocaleDateString([], { month: "short", day: "numeric" }) + " to " + b.toLocaleDateString([], { month: "short", day: "numeric" }) + ", all day";
  }
  const a = new Date(e.start), b = new Date(e.end);
  return a.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }) + "\n" + hm(e.start) + " to " + (sameDay(a, b) ? hm(e.end) : b.toLocaleDateString([], { month: "short", day: "numeric" }) + ", " + hm(e.end));
}
function details(e) {
  haptic("click");
  const cal = calOf(e.cal);
  const body = el("div", { class: "ed" });
  const w = el("p", { style: "margin:0;white-space:pre-line;font-size:16px;line-height:1.4" }); w.textContent = whenText(e);
  body.append(w);
  // The place opens in Google Maps (apps/google-maps catches maps.google.com links); a link (a meeting URL) opens as is.
  if (e.location) body.append(el("button", { style: "margin:0;padding:0;background:none;border:0;text-align:left;font:inherit;color:var(--accent)", text: e.location,
    onclick: () => post("/api/open", { url: /^https?:\/\//i.test(e.location) ? e.location : "https://maps.google.com/maps?q=" + encodeURIComponent(e.location) }).catch(() => toast("Could not open Maps")) }));
  const meta = el("div", { class: "pk-group" },
    el("div", { class: "pk-row" }, el("span", { class: "swatch", style: "--c:" + cal.color }), el("span", { class: "pk-main" }, el("div", { class: "pk-label", text: cal.name }), e.readonly ? el("div", { class: "pk-detail", text: "Subscribed: change it where it comes from" }) : null)),
    e.repeat !== "none" ? el("div", { class: "pk-row" }, el("span", { class: "pk-main" }, el("div", { class: "pk-label", text: "Repeats" })), el("span", { class: "pk-value", text: (REPEAT.find((r) => r[0] === e.repeat) || [0, "Custom"])[1] })) : null,
    !e.readonly ? el("div", { class: "pk-row" }, el("span", { class: "pk-main" }, el("div", { class: "pk-label", text: "Reminder" })), el("span", { class: "pk-value", text: (REMIND.find((r) => r[0] === e.reminder) || [0, "None"])[1] })) : null);
  body.append(meta);
  if (e.notes) body.append(el("p", { style: "margin:0;white-space:pre-wrap;color:var(--text-dim);font-size:15px;line-height:1.4", text: e.notes }));
  let s;
  const right = e.readonly ? null : el("button", { class: "pk-tb", text: "Edit", onclick: () => { s.close(); editor(e); } });
  if (!e.readonly) body.append(el("button", { class: "pk-btn pk-block pk-danger", text: e.repeat !== "none" ? "Delete all repeats" : "Delete event", onclick: async () => {
    if (!(await confirm("Delete " + e.title + "?", { ok: "Delete", danger: true, detail: e.repeat !== "none" ? "Every time it repeats goes too." : "" }))) return;
    try { await post("/api/calendar/event/delete", { id: e.id }); haptic("success"); s.close(); load(); } catch (err) { toast("Couldn't delete it"); }
  } }));
  s = sheet({ title: e.title, body, right });
}

function editor(e) {
  const isNew = !e;
  const local = S.calendars.filter((c) => c.kind === "local" || (c.kind === "dav" && !c.readonly));     // dav: an account's calendar (Settings > Accounts)
  const base = S.sel, now = new Date();
  const startD = isNew ? new Date(base.getFullYear(), base.getMonth(), base.getDate(), sameDay(base, now) ? now.getHours() + 1 : 9) : null;
  // an existing event opens at the time that was tapped (e.occ); saving sends that time along, and the server moves the
  // whole series by what changed on it (#148), never making this time the series' first
  const ev = isNew ? { title: "", location: "", allDay: false, start: startD.getTime(), end: startD.getTime() + 3600000, repeat: "none", reminder: 15, cal: (local[0] || {}).id, notes: "" }
    : { ...e };
  const body = el("div", { class: "ed" });
  const title = el("input", { type: "text", placeholder: "Title", value: ev.title || "", maxlength: "300" });
  const place = el("input", { type: "text", placeholder: "Location", value: ev.location || "", maxlength: "300" });
  const allDay = el("input", { type: "checkbox", class: "pk-switch" }); allDay.checked = !!ev.allDay;
  const toDate = (v) => (typeof v === "number" ? ymd(new Date(v)) : v);
  const toTime = (v) => (typeof v === "number" ? pad(new Date(v).getHours()) + ":" + pad(new Date(v).getMinutes()) : "09:00");
  const endDay = ev.allDay ? ymd(addDays(parseYmd(ev.end), -1)) : toDate(ev.end);
  const sd = el("input", { type: "date", value: toDate(ev.start), "aria-label": "Start date" }), st = el("input", { type: "time", value: toTime(ev.start), "aria-label": "Start time" });
  const edd = el("input", { type: "date", value: endDay, "aria-label": "End date" }), et = el("input", { type: "time", value: toTime(ev.end), "aria-label": "End time" });
  const when = el("div", { class: "when" }, el("label", { text: "Starts" }), sd, st, el("label", { text: "Ends" }), edd, et);
  const syncAllDay = () => { st.hidden = et.hidden = allDay.checked; };
  allDay.onchange = () => { haptic("click"); syncAllDay(); };
  syncAllDay();
  // keep the end after the start when the start moves (by the same length, as iOS)
  let len = (ev.allDay ? 0 : ev.end - ev.start) || 3600000;
  const stamp = (d, t) => { const [y, m, dd] = d.split("-").map(Number); const [h, mi] = (t || "00:00").split(":").map(Number); return new Date(y, m - 1, dd, h, mi).getTime(); };
  const moveEnd = () => { if (allDay.checked) { if (edd.value < sd.value) edd.value = sd.value; return; } const a = stamp(sd.value, st.value), b = a + len; edd.value = ymd(new Date(b)); et.value = pad(new Date(b).getHours()) + ":" + pad(new Date(b).getMinutes()); };
  sd.onchange = moveEnd; st.onchange = moveEnd;
  const noteLen = () => { if (!allDay.checked) { const d = stamp(edd.value, et.value) - stamp(sd.value, st.value); if (d > 0) len = d; } };
  edd.onchange = noteLen; et.onchange = noteLen;
  const pickRow = (label, list, get, set) => {
    const val = el("span", { class: "pk-value" });
    const r = el("button", { class: "pk-row", onclick: () => actions(label, list.map(([v, l]) => ({ label: l, value: v === get() ? "✓" : "", run: () => { set(v); val.textContent = l; } }))) },
      el("span", { class: "pk-main" }, el("div", { class: "pk-label", text: label })), val);
    val.textContent = (list.find(([v]) => v === get()) || [0, ""])[1];
    return r;
  };
  const cals = local.map((c) => [c.id, c.name]);
  const rows = el("div", { class: "pk-group" },
    el("label", { class: "pk-row" }, el("span", { class: "pk-main" }, el("div", { class: "pk-label", text: "All day" })), allDay),
    pickRow("Repeat", REPEAT, () => ev.repeat, (v) => { ev.repeat = v; }),
    pickRow("Reminder", REMIND, () => ev.reminder, (v) => { ev.reminder = v; }),
    cals.length > 1 ? pickRow("Calendar", cals, () => ev.cal, (v) => { ev.cal = v; }) : null);
  const notes = el("textarea", { placeholder: "Notes" }); notes.value = ev.notes || "";
  const err = el("div", { class: "err" }); err.hidden = true;
  body.append(title, place, when, rows, notes, err);
  let s;
  const saveBtn = el("button", { class: "pk-tb pk-on", text: isNew ? "Add" : "Save", onclick: async () => {
    const out = { id: isNew ? undefined : e.id, cal: ev.cal, title: title.value.trim() || "New event", location: place.value.trim(), notes: notes.value, allDay: allDay.checked, repeat: ev.repeat, reminder: ev.reminder };
    if (!isNew && e.repeat !== "none" && Number.isFinite(e.occ)) out.occ = e.occ;
    if (allDay.checked) { out.start = sd.value; out.end = ymd(addDays(parseYmd(edd.value < sd.value ? sd.value : edd.value), 1)); }
    else { out.start = stamp(sd.value, st.value); out.end = stamp(edd.value, et.value); if (out.end <= out.start) { err.textContent = "The end is before the start."; err.hidden = false; haptic("error"); return; } }
    saveBtn.disabled = true;
    try { await post("/api/calendar/event", out); haptic("success"); s.close(); S.sel = startOfDay(new Date(allDay.checked ? parseYmd(out.start) : out.start)); load(); }
    catch (x) { saveBtn.disabled = false; err.textContent = x.message || "Couldn't save it"; err.hidden = false; }
  } });
  const cancel = el("button", { class: "pk-tb", text: "Cancel", onclick: () => s.close() });
  s = sheet({ title: isNew ? "New event" : "Edit event", body, left: cancel, right: saveBtn });
}
$("add").onclick = () => { haptic("click"); editor(null); };

// ---- calendars ----
async function calendarsSheet() {
  haptic("click");
  try { S.calendars = (await api("/api/calendar/calendars")).calendars || []; } catch { /* keep what we have */ }
  const body = el("div", {});
  const list = el("div", { class: "pk-group" });
  const fill = () => {
    list.textContent = "";
    for (const c of S.calendars) {
      const sw = el("input", { type: "checkbox", class: "pk-switch", "aria-label": "Show " + c.name }); sw.checked = c.visible !== false;
      sw.onchange = async () => { haptic("click"); c.visible = sw.checked; try { await post("/api/calendar/calendars", { action: "update", id: c.id, visible: sw.checked }); load(); } catch { toast("Couldn't change it"); } };
      const sub = c.kind === "sub" ? (c.error ? "Couldn't update: " + c.error : c.fetchedAt ? "Subscribed, updated " + new Date(c.fetchedAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "Subscribed") : c.kind === "dav" ? (c.account ? "From " + c.account : "From an account") + (c.readonly ? ", read only" : "") : "On this phone";
      const r = el("div", { class: "pk-row" }, el("span", { class: "swatch", style: "--c:" + c.color }),
        el("button", { class: "pk-main", style: "background:none;border:0;color:inherit;font:inherit;text-align:left;padding:0", onclick: () => calMenu(c) },
          el("div", { class: "pk-label", text: c.name }), el("div", { class: "pk-detail", text: sub })), sw);
      list.append(r);
    }
  };
  const calMenu = (c) => actions(c.name, [
    { label: "Rename", run: async () => { const n = await prompt("Rename", { value: c.name }); if (n) { await post("/api/calendar/calendars", { action: "update", id: c.id, name: n }).catch(() => toast("Couldn't rename it")); refresh(); } } },
    ...(c.kind === "sub" ? [{ label: "Update now", run: async () => { await post("/api/calendar/refresh", {}).catch(() => {}); refresh(); } }] : []),
    // an account's calendar is not deleted from here (its server keeps it): Settings > Accounts turns its calendars off
    ...(c.kind === "dav" ? [{ label: "Account settings", run: () => post("/api/navigate", { view: "settings", section: "accounts" }).catch(() => toast("Open Settings > Accounts")) }] : [{ label: "Delete calendar", danger: true, run: async () => {
      if (!(await confirm("Delete " + c.name + "?", { ok: "Delete", danger: true, detail: c.kind === "sub" ? "Its events leave this phone. The calendar itself stays where it comes from." : "Its events are deleted too." }))) return;
      try { await post("/api/calendar/calendars", { action: "delete", id: c.id }); refresh(); load(); } catch (x) { toast(x.message || "Couldn't delete it"); }
    } }]),
  ]);
  const refresh = async () => { try { S.calendars = (await api("/api/calendar/calendars")).calendars || []; } catch { /* keep */ } fill(); };
  fill();
  const addLocal = el("button", { class: "pk-row", onclick: async () => { const n = await prompt("New calendar", { placeholder: "Name" }); if (!n) return; try { await post("/api/calendar/calendars", { action: "add", name: n }); refresh(); } catch { toast("Couldn't add it"); } } },
    el("span", { class: "pk-main" }, el("div", { class: "pk-label", text: "Add calendar" })));
  const addSub = el("button", { class: "pk-row", onclick: async () => {
    const url = await prompt("Subscribe to a calendar", { placeholder: "https:// or webcal:// link to an .ics", ok: "Subscribe", type: "url",
      detail: "Google: Settings for a calendar, Secret address in iCal format. iCloud: share the calendar as a public calendar. Outlook: Publish a calendar, ICS link." });
    if (!url) return;
    toast("Subscribing...");
    try { const r = await post("/api/calendar/calendars", { action: "add", url }); haptic("success"); toast(r.calendar && r.calendar.error ? "Added, but it couldn't be read yet: " + r.calendar.error : "Subscribed to " + r.calendar.name); refresh(); load(); }
    catch (x) { toast(x.message || "Couldn't subscribe"); }
  } }, el("span", { class: "pk-main" }, el("div", { class: "pk-label", text: "Subscribe to a calendar" }), el("div", { class: "pk-detail", text: "Google, iCloud or Outlook, by its .ics link" })));
  body.append(list, el("p", { class: "pk-section-h", text: "Add" }), el("div", { class: "pk-group" }, addLocal, addSub));
  sheet({ title: "Calendars", body, onClose: () => load() });
}
$("cals").onclick = calendarsSheet;

// ---- staying current ----
try {
  const es = new EventSource("/api/events");
  es.addEventListener("message", (m) => { try { const ev = JSON.parse(m.data); if (ev.type === "calendar") { S.calendars = []; load(); } } catch { /* not ours */ } });
  es.onopen = () => load();
} catch { /* no events */ }
document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
let midnight = 0;
const armMidnight = () => { clearTimeout(midnight); const n = new Date(); midnight = setTimeout(() => { render(); armMidnight(); }, addDays(startOfDay(n), 1) - n + 1000); };
armMidnight();
// A deep link from system search (shell/ui/search.js, board #71): #date=YYYY-MM-DD shows that day, &event=ID&occ=MS
// opens that occurrence.
// Two loads can overlap at the start (the event stream's open loads too, and the older one then gives way), so the
// event opens at the first render that has events, within 5 s.
const deep = new URLSearchParams(location.hash.slice(1));
if (location.hash) history.replaceState(null, "", location.pathname);
if (/^\d{4}-\d{2}-\d{2}$/.test(deep.get("date") || "")) S.sel = parseYmd(deep.get("date"));
deepEvent = deep.get("event") ? { id: deep.get("event"), occ: Number(deep.get("occ")), until: Date.now() + 5000 } : null;
load();
