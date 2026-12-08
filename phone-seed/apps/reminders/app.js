// Reminders (ui lane, board #57; server side shell/reminders.mjs, docs/APPS.md "Reminders app"). Smart lists (Today,
// Scheduled, Flagged, All) and Completed, your lists with their open counts. A list pushes a screen: tap the circle to
// tick an item (it stays a moment, then leaves), tap the text to edit it in a sheet (notes, date and time, flag,
// priority, list, delete), type at the bottom to add one. A due item notifies at its time, also with the screen off.

const { api, el, sheet, actions, toast, haptic, prompt, confirm, push } = window.PK;
const post = (p, body) => api(p, { body });
const $ = (id) => document.getElementById(id);
const S = { lists: [], items: [] };
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
const todayKey = () => ymd(new Date());
const dueMs = (it) => { if (!it.due) return null; const [y, m, d] = it.due.split("-").map(Number); const [h, mi] = it.dueTime ? it.dueTime.split(":").map(Number) : [23, 59]; return new Date(y, m - 1, d, h, mi).getTime(); };
const late = (it) => !it.done && it.due && dueMs(it) < Date.now();
function dueText(it) {
  if (!it.due) return "";
  const [y, m, d] = it.due.split("-").map(Number), day = new Date(y, m - 1, d), t = todayKey();
  const tm = new Date(Date.now() + 86400000), ys = new Date(Date.now() - 86400000);
  const name = it.due === t ? "Today" : it.due === ymd(tm) ? "Tomorrow" : it.due === ymd(ys) ? "Yesterday" : day.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  return it.dueTime ? name + ", " + PK.time(new Date(y, m - 1, d, ...it.dueTime.split(":").map(Number))) : name;
}
const SMART = {
  // Today's icon shows the date in white at 13 px: #0073E8 gives 4.55:1 (#0A84FF gave 3.65)
  today: { name: "Today", color: "#0073E8", sym: "", has: (it) => !it.done && it.due && it.due <= todayKey() },
  scheduled: { name: "Scheduled", color: "#FF3B30", sym: "cal", has: (it) => !it.done && !!it.due },
  flagged: { name: "Flagged", color: "#FF9F0A", sym: "flag", has: (it) => !it.done && it.flagged },
  all: { name: "All", color: "#636366", sym: "tray", has: (it) => !it.done },
  completed: { name: "Completed", color: "#8E8E93", has: (it) => it.done },
};
const listOf = (id) => S.lists.find((l) => l.id === id) || S.lists[0] || { name: "Reminders", color: "#0A84FF" };
// lists new reminders can go to (an account's list can be read-only on its server, issue #1028)
const writable = () => S.lists.filter((l) => !l.readonly);

async function load() {
  try { const r = await api("/api/reminders"); S.lists = r.lists || []; S.items = r.items || []; } catch { toast("Couldn't load reminders. Try again"); }
  renderHome();
  for (const f of screens) f();
}
const screens = new Set();       // the open list screens re-render on a change

function renderHome() {
  const H = $("home");
  H.textContent = "";
  const grid = el("div", { class: "smart" });
  for (const k of ["today", "scheduled", "flagged", "all"]) {
    const s = SMART[k], n = S.items.filter(s.has).length;
    grid.append(el("button", { "aria-label": s.name + ", " + n, onclick: () => openList({ smart: k }) },
      el("span", { class: "row1" }, el("span", { class: "ic", style: "--c:" + s.color }, s.sym ? el("i", { class: "g", style: "--m:url(ic/" + s.sym + ".png)" }) : String(new Date().getDate())), el("span", { class: "n", text: String(n) })),
      el("span", { class: "l", text: s.name })));
  }
  H.append(grid);
  H.append(el("p", { class: "pk-section-h", text: "My lists" }));
  const g = el("div", { class: "pk-group" });
  for (const l of S.lists) {
    const n = S.items.filter((it) => it.list === l.id && !it.done).length;
    g.append(el("button", { class: "pk-row", onclick: () => openList({ list: l.id }) }, el("span", { class: "dot", style: "--c:" + l.color }),
      el("span", { class: "pk-main" }, el("div", { class: "pk-label", text: l.name }), l.kind === "dav" ? el("div", { class: "pk-detail", text: (l.account ? "From " + l.account : "From an account") + (l.readonly ? ", read only" : "") }) : null),
      el("span", { class: "pk-value", text: String(n) })));
  }
  g.append(el("button", { class: "pk-row", onclick: async () => { const n = await prompt("New list", { placeholder: "Name" }); if (!n) return; try { await post("/api/reminders/list", { action: "add", name: n }); load(); } catch { toast("Couldn't add the list"); } } },
    el("i", { class: "g addi", style: "--m:url(ic/add.png)" }), el("span", { class: "pk-main" }, el("div", { class: "pk-label", text: "Add list", style: "color:var(--accent)" }))));
  H.append(g);
  H.append(el("div", { class: "pk-group", style: "margin-top:14px" }, el("button", { class: "pk-row", onclick: () => openList({ smart: "completed" }) },
    el("span", { class: "pk-main" }, el("div", { class: "pk-label", text: "Completed" })), el("span", { class: "pk-value", text: String(S.items.filter((it) => it.done).length) }))));
}

function itemRow(it, color, onTick) {
  const r = el("div", { class: "it" + (it.done ? " done" : ""), style: "--c:" + color });
  const tick = el("button", { class: "tick" + (it.done ? " done" : ""), "aria-label": it.done ? "Mark " + it.title + " as not done" : "Mark " + it.title + " as done", onclick: () => onTick(it, tick, r) });
  const dt = dueText(it);
  const m = el("button", { class: "m", onclick: () => editor(it) },
    el("b", {}, it.priority ? el("span", { class: "pri", text: "!".repeat(it.priority) }) : null, document.createTextNode(it.title)),
    dt || it.notes ? el("span", { class: late(it) ? "late" : "", text: [dt, it.notes ? it.notes.split("\n")[0].slice(0, 80) : ""].filter(Boolean).join("  ·  ") }) : null);
  r.append(tick, m);
  if (it.flagged) r.append(el("i", { class: "g flag", style: "--m:url(ic/flag.png)" }));
  return r;
}

function openList(which) {
  const smart = which.smart ? SMART[which.smart] : null;
  const list = which.list ? listOf(which.list) : null;
  const scr = el("div", { class: "pk-app" });
  const hdr = el("header", { class: "pk-header" });
  const back = el("button", { class: "pk-back", text: "Lists" });
  const more = list ? el("button", { class: "pk-ib", "aria-label": "List options", onclick: () => listMenu(list) }, el("i", { class: "g", style: "--m:url(ic/more.png)" })) : el("span", { class: "pk-ib" });
  const title = el("h1", { class: "pk-title", style: "color:" + (smart ? smart.color : list.color) });
  hdr.append(el("div", { class: "pk-nav" }, back, el("span", { class: "pk-nav-title" }), more), title);
  const body = el("main", { class: "pk-scroll lscroll" });
  scr.append(hdr, body);
  let pending = new Set();          // ticked a moment ago: still shown
  // One group and one quick-add row for the life of the screen; a render swaps only the rows above it. It rebuilt the
  // whole body, input included, on every load: the focused input left the page, so the keyboard closed after each
  // added item and text typed while the list reloaded was lost (#149).
  const g = el("div", { class: "pk-group" });
  body.append(g);
  let quick = null;
  const quickRow = () => {
    const inp = el("input", { type: "text", placeholder: "New reminder", "aria-label": "New reminder", enterkeyhint: "done" });
    inp.addEventListener("keydown", async (e) => {
      if (e.key !== "Enter" || !inp.value.trim()) return;
      const title = inp.value.trim(); inp.value = "";
      try { await post("/api/reminders/item", { list: list ? list.id : writable()[0].id, title, due: which.smart === "today" ? todayKey() : undefined }); haptic("tick"); load(); } catch { toast("Couldn't add it"); }
    });
    return el("div", { class: "quick" }, el("span", { class: "tick dash", style: "margin-top:0", "aria-hidden": "true" }), inp);
  };
  const render = () => {
    const l2 = list ? listOf(list.id) : null;
    title.textContent = smart ? smart.name : l2.name;
    const items = S.items.filter((it) => (smart ? smart.has(it) || pending.has(it.id) : it.list === l2.id && (!it.done || pending.has(it.id))))
      .sort((a, b) => (a.done - b.done) || ((dueMs(a) ?? Infinity) - (dueMs(b) ?? Infinity)) || (b.priority || 0) - (a.priority || 0) || a.created - b.created);
    for (const c of [...g.children]) if (c !== quick) c.remove();
    const rows = document.createDocumentFragment();
    for (const it of items) rows.append(itemRow(it, listOf(it.list).color, tickIt));
    if (!items.length && !(list || which.smart === "today")) rows.append(el("div", { class: "empty", text: which.smart === "completed" ? "Nothing completed yet" : "Nothing here" }));
    g.insertBefore(rows, quick);
    const canAdd = (list && !listOf(list.id).readonly) || (!list && which.smart === "today" && writable().length);
    if (canAdd && !quick) g.append((quick = quickRow()));
    else if (!canAdd && quick) { quick.remove(); quick = null; }
  };
  const tickIt = async (it, tick, row) => {
    haptic("click");
    const done = !it.done;
    tick.classList.toggle("done", done); row.classList.toggle("done", done);
    if (done) { pending.add(it.id); setTimeout(() => { pending.delete(it.id); render(); }, 1600); }
    try { await post("/api/reminders/item/done", { id: it.id, done }); it.done = done; renderHome(); } catch { toast("Couldn't change it"); load(); }
  };
  screens.add(render);
  render();
  const s = push(scr, { onPop: () => screens.delete(render) });
  back.onclick = () => window.PK.back();
  return s;
}

function listMenu(l) {
  actions(l.name, [
    { label: "Rename", run: async () => { const n = await prompt("Rename list", { value: l.name }); if (n) { await post("/api/reminders/list", { action: "update", id: l.id, name: n }).catch(() => toast("Couldn't rename it")); load(); } } },
    // an account's list is not deleted from here (its server keeps it): Settings > Accounts turns its lists off
    ...(l.kind === "dav" ? [{ label: "Account settings", run: () => post("/api/navigate", { view: "settings", section: "accounts" }).catch(() => toast("Open Settings > Accounts")) }] : [{ label: "Delete list", danger: true, run: async () => {
      if (!(await confirm("Delete " + l.name + "?", { ok: "Delete", danger: true, detail: "Its reminders are deleted too." }))) return;
      try { await post("/api/reminders/list", { action: "delete", id: l.id }); window.PK.back(); load(); } catch (e) { toast(e.message || "Couldn't delete it"); }
    } }]),
  ]);
}

function editor(it) {
  const isNew = !it;
  const v = it ? { ...it } : { title: "", notes: "", due: null, dueTime: null, flagged: false, priority: 0, list: (writable()[0] || {}).id };
  const body = el("div", { class: "ed" });
  const title = el("input", { type: "text", placeholder: "Title", value: v.title, maxlength: "300" });
  const notes = el("textarea", { placeholder: "Notes" }); notes.value = v.notes || "";
  const dateOn = el("input", { type: "checkbox", class: "pk-switch", "aria-label": "Date" }); dateOn.checked = !!v.due;
  const date = el("input", { type: "date", value: v.due || todayKey(), "aria-label": "Due date" });
  const timeOn = el("input", { type: "checkbox", class: "pk-switch", "aria-label": "Time" }); timeOn.checked = !!v.dueTime;
  const time = el("input", { type: "time", value: v.dueTime || "09:00", "aria-label": "Due time" });
  const flag = el("input", { type: "checkbox", class: "pk-switch", "aria-label": "Flag" }); flag.checked = !!v.flagged;
  const sync = () => { date.hidden = !dateOn.checked; timeOn.closest(".pk-row").hidden = !dateOn.checked; time.hidden = !(dateOn.checked && timeOn.checked); };
  dateOn.onchange = timeOn.onchange = () => { haptic("click"); sync(); };
  const seg = el("div", { class: "pk-seg", role: "tablist" });
  ["None", "Low", "Medium", "High"].forEach((n, i) => seg.append(el("button", { class: v.priority === i ? "pk-on" : "", text: n, onclick: () => { haptic("click"); v.priority = i; for (const b of seg.children) b.classList.toggle("pk-on", b === seg.children[i]); } })));
  const listVal = el("span", { class: "pk-value", text: listOf(v.list).name });
  const rows = el("div", { class: "pk-group" },
    el("label", { class: "pk-row" }, el("span", { class: "pk-main" }, el("div", { class: "pk-label", text: "Date" })), date, dateOn),
    el("label", { class: "pk-row" }, el("span", { class: "pk-main" }, el("div", { class: "pk-label", text: "Time" })), time, timeOn),
    el("label", { class: "pk-row" }, el("span", { class: "pk-main" }, el("div", { class: "pk-label", text: "Flag" })), flag),
    writable().length > 1 ? el("button", { class: "pk-row", onclick: () => actions("List", writable().map((l) => ({ label: l.name, value: l.id === v.list ? "✓" : "", run: () => { v.list = l.id; listVal.textContent = l.name; } }))) },
      el("span", { class: "pk-main" }, el("div", { class: "pk-label", text: "List" })), listVal) : null);
  body.append(title, notes, rows, el("p", { class: "pk-section-h", text: "Priority" }), seg);
  sync();
  let s;
  if (!isNew) body.append(el("button", { class: "pk-btn pk-block pk-danger", text: "Delete reminder", onclick: async () => {
    try { await post("/api/reminders/item/delete", { id: it.id }); haptic("success"); s.close(); load(); } catch { toast("Couldn't delete it"); }
  } }));
  const save = el("button", { class: "pk-tb pk-on", text: isNew ? "Add" : "Done", onclick: async () => {
    if (!title.value.trim()) { title.focus(); return; }
    try {
      await post("/api/reminders/item", { id: isNew ? undefined : it.id, list: v.list, title: title.value.trim(), notes: notes.value, flagged: flag.checked, priority: v.priority,
        due: dateOn.checked ? date.value : null, dueTime: dateOn.checked && timeOn.checked ? time.value : null });
      haptic("success"); s.close(); load();
    } catch (e) { toast(e.message || "Couldn't save it"); }
  } });
  s = sheet({ title: isNew ? "New reminder" : "Details", body, left: el("button", { class: "pk-tb", text: "Cancel", onclick: () => s.close() }), right: save });
}
$("add").onclick = () => { haptic("click"); editor(null); };

try {
  const es = new EventSource("/api/events");
  es.addEventListener("message", (m) => { try { if (JSON.parse(m.data).type === "reminders") load(); } catch { /* not ours */ } });
  es.onopen = () => load();
} catch { /* no events */ }
document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
// A deep link from system search (board #71): #item=ID opens its list and its details.
const deep = new URLSearchParams(location.hash.slice(1)).get("item");
load().then(() => {
  const it = deep && S.items.find((x) => x.id === deep);
  if (it) { openList(it.done ? { smart: "completed" } : { list: it.list }); editor(it); }
  if (location.hash) history.replaceState(null, "", location.pathname);
});
