// Settings > Focus (ui lane, board #76, issue #252; parity B08). The four Focus modes of shell/focus.mjs (Do Not
// Disturb, Sleep, Work, Personal): which is on and how long, and for each one the people who may call through, the
// apps whose notifications still show, and a schedule (start, end, days). Routes: GET/POST /api/focus,
// POST /api/focus/mode; the lists come from /api/contacts and /api/notifications/apps. Called once by settings.js; a
// mode opens on its own page (push("focus-mode", {id})).
import { choiceRow, choiceSheet } from "./choice.js";
import { time as fmtTime } from "./timefmt.js";   // 12 or 24-hour (#150)

const CSS = `
.fc-days { display: flex; gap: calc(6px * var(--u)); padding: calc(4px * var(--u)) calc(16px * var(--u)) calc(12px * var(--u)); }
.fc-days button { flex: 1; min-width: 0; height: calc(40px * var(--u)); border-radius: 50%; aspect-ratio: 1; max-width: calc(44px * var(--u));
  background: var(--surface-2); color: var(--text-dim); font: inherit; font-size: calc(13px * var(--t)); font-weight: 600; border: 0; }
.fc-days button.on { background: var(--accent); color: var(--accent-text, #fff); }
.fc-times { display: flex; gap: calc(12px * var(--u)); padding: calc(4px * var(--u)) calc(16px * var(--u)) calc(10px * var(--u)); }
.fc-times label { flex: 1; display: flex; flex-direction: column; gap: calc(4px * var(--u)); font-size: calc(13px * var(--t)); color: var(--text-dim); }
.fc-times input { min-height: calc(44px * var(--u)); padding: 0 calc(10px * var(--u)); border-radius: calc(10px * var(--u)); border: 1px solid var(--border-2);
  background: var(--surface-2); color: var(--text); font: inherit; font-size: calc(16px * var(--t)); flex: none; }
.fc-x { flex: none; width: calc(44px * var(--u)); height: calc(44px * var(--u)); display: grid; place-items: center; color: var(--text-dim); background: none; border: 0; font-size: calc(20px * var(--t)); }
.fc-add { color: var(--accent); }
.fc-about { font-size: calc(13px * var(--t)); color: var(--text-dim); line-height: 1.4; padding: calc(12px * var(--u)) calc(16px * var(--u)); }
`;

export function focusPage(h) {
  const { makePage, group, cards, row, toggle, el, api, toast, haptic, sums, open } = h;
  if (!document.getElementById("fc-css")) { const s = el("style"); s.id = "fc-css"; s.textContent = CSS; document.head.append(s); }
  const root = makePage("focus", "Focus", loadRoot);
  group("focusModes", "", root.body);
  group("focusAbout", "", root.body);
  makePage("focus-mode", "Focus", loadMode);

  const CALLS = [["everyone", "Everyone"], ["favorites", "Favorites"], ["people", "Chosen people"], ["none", "No one"]];
  const DAYS = ["S", "M", "T", "W", "T", "F", "S"];
  const DAYNAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const CHEV = '<svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg>';
  const time = (t) => fmtTime(new Date(t));
  const hm = (s) => { const [H, M] = s.split(":").map(Number); return fmtTime(new Date(2000, 0, 1, H, M)); };
  // "every day", "weekdays", "weekends", a run as "Sun to Thu", else "Mon, Wed, Fri"
  const daysText = (d) => {
    if (d.length === 7) return "every day";
    if (d.join() === "1,2,3,4,5") return "weekdays";
    if (d.join() === "0,6") return "weekends";
    const short = (x) => DAYNAMES[x].slice(0, 3);
    const run = d.length >= 3 && d.every((x, i) => i === 0 || x === d[i - 1] + 1);
    return run ? short(d[0]) + " to " + short(d[d.length - 1]) : d.map(short).join(", ");
  };
  function status(f, m) {
    if (f.active === m.id) return f.until ? "On until " + time(f.until) : f.auto ? "On, by its schedule" : "On";
    return m.schedule.on ? hm(m.schedule.start) + " to " + hm(m.schedule.end) + ", " + daysText(m.schedule.days) : "";
  }
  function summary(f) { if (sums.focus && f) { const m = f.active && f.modes.find((x) => x.id === f.active); sums.focus.textContent = m ? m.name : ""; } }
  function navRow(label, sub, value, onTap) {
    const r = el("button", "st-row st-nav-row");
    r.type = "button";
    const g = el("div", "grow");
    g.append(el("span", "", label));
    if (sub) g.append(el("span", "dim", sub));
    const v = el("span", "mono-v", value || ""), c = el("span", "st-chev");
    c.innerHTML = CHEV;
    r.append(g, v, c);
    r.onclick = () => { haptic("tick"); onTap(); };
    return r;
  }
  async function send(path, body) {
    let r = null;
    try { r = await api(path, body); } catch { r = null; }
    if (!r || r.ok === false) { toast((r && r.error) || "Couldn't change it"); return null; }
    summary(r);
    return r;
  }

  // ---- the list of modes ----
  async function loadRoot() {
    let f;
    try { f = await api("/api/focus"); } catch { f = null; }
    cards.focusModes.textContent = ""; cards.focusAbout.textContent = "";
    if (!f || f.ok === false) { cards.focusModes.append(row("Focus unavailable")); return; }
    summary(f);
    for (const m of f.modes) cards.focusModes.append(navRow(m.name, status(f, m), f.active === m.id ? "On" : "", () => open("focus-mode", { id: m.id })));
    cards.focusAbout.append(el("div", "fc-about", "A Focus quiets notifications and calls, except the people and apps you choose. Turning one on turns Do Not Disturb on; turning Do Not Disturb off in the control center ends it."));
  }

  // ---- one mode ----
  let cur = null;           // {id}
  async function loadMode(opts) {
    if (opts && opts.id) cur = { id: opts.id };
    if (!cur) return;
    const pg = h.pages["focus-mode"];           // settings.js passes its pages (makePage's records)
    let f, apps, book;
    try { [f, apps, book] = await Promise.all([api("/api/focus"), api("/api/notifications/apps").catch(() => []), api("/api/contacts").catch(() => null)]); } catch { f = null; }
    const body = pg.body;
    const big = body.querySelector(".st-title") || el("div", "st-title");
    body.textContent = "";
    body.append(big);
    if (!f || f.ok === false) { const c = el("div", "st-card"); c.append(row("Focus unavailable")); body.append(c); return; }
    summary(f);
    const m = f.modes.find((x) => x.id === cur.id);
    if (!m) return;
    big.textContent = m.name;
    const small = pg.el.querySelector(".st-ntitle");
    if (small) small.textContent = m.name;
    const appList = Array.isArray(apps) ? apps : (apps && apps.apps) || [];
    const people = (book && book.items) || [];
    const card = (label) => { const g = el("div", "st-group"); if (label) g.append(el("div", "st-label", label)); const c = el("div", "st-card"); g.append(c); body.append(g); return c; };
    const again = () => loadMode();

    // on / off
    const on = card("");
    const isOn = f.active === m.id;
    on.append(row(isOn ? "On" : "Turn on", toggle(isOn, async (v) => { await send("/api/focus", { on: v ? m.id : null }); again(); loadRoot(); }), status(f, m) || "Until you turn it off"));
    if (!isOn) on.append(navRow("Turn on for 1 hour", "", "", async () => { await send("/api/focus", { on: m.id, minutes: 60 }); again(); loadRoot(); }));

    // people (#184): their calls (with "Chosen people") and their messages get through
    const pp = card("People");
    pp.append(el("div", "fc-about", "Calls from these people ring when Allow calls from is Chosen people, and their texts always get through this Focus."));
    for (const id of m.people) {
      const c = people.find((x) => x.id === id);
      const x = el("button", "fc-x", "×");
      x.setAttribute("aria-label", "Remove " + (c ? c.name : "this person"));
      x.onclick = async () => { haptic("tick"); await send("/api/focus/mode", { id: m.id, people: m.people.filter((y) => y !== id) }); again(); };
      pp.append(row(c ? c.name : "Removed contact", x));
    }
    const left = people.filter((c) => !m.people.includes(c.id) && c.phones && c.phones.length);
    const add = navRow("Add a person", "", "", () => {
      if (!left.length) { toast(people.length ? "Everyone is on the list" : "No contacts yet"); return; }
      choiceSheet({ title: "Add a person", items: left.map((c) => [c.id, c.name]), cur: null, haptic,
        onPick: async (id) => { await send("/api/focus/mode", { id: m.id, people: [...m.people, id] }); again(); } });
    });
    add.querySelector(".grow span").classList.add("fc-add");
    pp.append(add);

    const pc = card("Calls from");
    pc.append(choiceRow({ label: "Allow calls from", items: CALLS, cur: m.calls, haptic, title: "Allow calls from",
      onPick: async (v) => { await send("/api/focus/mode", { id: m.id, calls: v }); again(); } }));
    // repeat callers (#184): one setting for every Focus and Do Not Disturb
    const rp = f.repeat || { on: true, minutes: 3 };
    pc.append(row("Repeated calls", toggle(rp.on, (v) => send("/api/focus/repeat", { on: v })),
      "A second call from the same number within " + rp.minutes + " minutes rings"));

    // apps
    const ac = card("Apps that still notify");
    for (const id of m.apps) {
      const a = appList.find((x) => x.appId === id);
      const x = el("button", "fc-x", "×");
      x.setAttribute("aria-label", "Remove " + (a ? a.name : id));
      x.onclick = async () => { haptic("tick"); await send("/api/focus/mode", { id: m.id, apps: m.apps.filter((y) => y !== id) }); again(); };
      ac.append(row(a ? a.name : id, x));
    }
    const leftApps = appList.filter((a) => !m.apps.includes(a.appId));
    const addApp = navRow("Add an app", m.apps.length ? "" : "None: every app waits until the Focus ends", "", () => {
      if (!leftApps.length) { toast("No other apps have sent notifications yet"); return; }
      choiceSheet({ title: "Add an app", items: leftApps.map((a) => [a.appId, a.name]), cur: null, haptic,
        onPick: async (id) => { await send("/api/focus/mode", { id: m.id, apps: [...m.apps, id] }); again(); } });
    });
    addApp.querySelector(".grow span").classList.add("fc-add");
    ac.append(addApp);

    // schedule
    const sc = card("Schedule");
    sc.append(row("Turn on by itself", toggle(m.schedule.on, async (v) => { await send("/api/focus/mode", { id: m.id, schedule: { on: v } }); again(); loadRoot(); })));
    if (m.schedule.on) {
      const t = el("div", "fc-times");
      for (const [k, label] of [["start", "From"], ["end", "To"]]) {
        const l = el("label", "", label), i = el("input");
        i.type = "time"; i.value = m.schedule[k];
        i.onchange = async () => { if (!i.value) return; await send("/api/focus/mode", { id: m.id, schedule: { [k]: i.value } }); loadRoot(); };
        l.append(i); t.append(l);
      }
      sc.append(t);
      const d = el("div", "fc-days");
      DAYS.forEach((name, i) => {
        const b = el("button", m.schedule.days.includes(i) ? "on" : "", name);
        b.setAttribute("aria-label", DAYNAMES[i]);
        b.setAttribute("aria-pressed", String(m.schedule.days.includes(i)));
        b.onclick = async () => {
          haptic("tick");
          const next = m.schedule.days.includes(i) ? m.schedule.days.filter((x) => x !== i) : [...m.schedule.days, i];
          if (!next.length) { toast("Keep at least one day"); return; }
          const r = await send("/api/focus/mode", { id: m.id, schedule: { days: next } });
          if (r) again();
        };
        d.append(b);
      });
      sc.append(d);
    }
  }
  return { summary: () => api("/api/focus").then(summary).catch(() => {}) };
}
