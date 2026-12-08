import { time as fmtTime } from "./timefmt.js";   // 12 or 24-hour (#150)
import { siteHint, sitePage } from "./web-notify-model.js";   // the per-site page's data (board #5)
import { agentTrustCard } from "./settings-agenttrust.js";       // "While an agent works" (board #86)
// Settings > Privacy (ui lane, board #54, A08): what uses the camera and the microphone now, and every use since, from
// shell/privacy.mjs (GET /api/privacy, /api/privacy/log; the `privacy` event while the page is open). Green is a camera,
// orange the microphone, as the dots in the status bars. Called once by settings.js with its builders. Nothing polls:
// the page reads the log when it opens and follows the event while it is on screen.

const CSS = `
.pv-dot { width: calc(10px * var(--u)); height: calc(10px * var(--u)); border-radius: 50%; flex: none; }
.pv-dot.cam { background: #34C759; } .pv-dot.mic { background: #FF9F0A; }
.pv-row { display: flex; align-items: center; gap: calc(12px * var(--u)); min-height: calc(52px * var(--u)); padding: calc(8px * var(--u)) calc(16px * var(--u)); }
.pv-row + .pv-row { border-top: 1px solid var(--border); }
.pv-row .grow { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: calc(2px * var(--u)); }
.pv-row .grow span:first-child { font-size: calc(15px * var(--t)); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pv-row .live { color: var(--accent); }
.pv-about { font-size: calc(13px * var(--t)); color: var(--text-dim); line-height: 1.4; }
`;

export function privacyPage(h) {
  const { makePage, group, cards, row, btn, toggle, note, el, api, toast, haptic, sums, open, diagnostics } = h;
  if (!document.getElementById("pv-css")) { const s = el("style"); s.id = "pv-css"; s.textContent = CSS; document.head.append(s); }
  const KIND = { cam: "Camera", mic: "Microphone" };
  const time = (t) => fmtTime(new Date(t));
  const day = (t) => {
    const d = new Date(t), today = new Date(); today.setHours(0, 0, 0, 0);
    const diff = Math.round((today - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
    return diff <= 0 ? "Today" : diff === 1 ? "Yesterday" : d.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
  };
  const span = (a, b) => { const m = Math.round((b - a) / 60000); return m < 1 ? "under a minute" : m < 60 ? m + " min" : Math.floor(m / 60) + " h" + (m % 60 ? " " + (m % 60) + " min" : ""); };
  const line = (kind, app, sub, live) => {
    const r = el("div", "pv-row");
    const g = el("div", "grow");
    g.append(el("span", "", app), el("span", "dim" + (live ? " live" : ""), sub));
    r.append(el("span", "pv-dot " + kind), g);
    return r;
  };

  function summary(s) { if (sums.privacy) sums.privacy.textContent = s && (s.cam.length || s.mic.length) ? "In use" : ""; }

  function renderNow(s) {
    const card = cards.privacyNow;
    card.textContent = "";
    summary(s);
    const all = [...(s.cam || []).map((x) => ["cam", x]), ...(s.mic || []).map((x) => ["mic", x])];
    if (!all.length) card.append(row("Nothing is using the camera or the microphone"));
    for (const [k, x] of all) card.append(line(k, x.app, KIND[k] + ", since " + time(x.since), true));
    card.append(wakeRow);
  }
  // The wake word listener holds the microphone without the orange dot (it hears the phrase on the phone and keeps
  // nothing), so it is named here with its state and a way to its settings (Coordinator, 2026-11-06).
  const wakeRow = el("button", "st-row st-nav-row");
  wakeRow.type = "button";
  const wg = el("div", "grow"), wv = el("span", "mono-v", "");
  wg.append(el("span", "", "Wake word listening (on device)"), el("span", "dim", "Hears the phrase on the phone and keeps nothing; no orange dot"));
  const chev = el("span", "st-chev");
  chev.innerHTML = '<svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg>';
  wakeRow.append(wg, wv, chev);
  wakeRow.onclick = () => { haptic("tick"); if (open) open("assistant"); };
  const wakeState = () => api("/api/assistant").then((a) => { wv.textContent = a && a.ok ? (a.wake && a.wake.listening ? "Listening" : a.config && a.config.wake === "off" ? "Off" : "Not now") : ""; }).catch(() => {});

  // One group per day, as Settings draws any section: the day as its label, the uses in a card.
  function renderLog(items) {
    logHost.textContent = "";
    const done = items || [];
    const group1 = (label) => { const g = el("div", "st-group"); g.append(el("div", "st-label", label)); const c = el("div", "st-card"); g.append(c); logHost.append(g); return c; };
    if (!done.length) { group1("Camera and microphone use").append(row("No camera or microphone use yet")); return; }
    // Short uses of one app in a row (a recorder that opens the microphone every few seconds filled the page with
    // dozens of "An app, Microphone" rows) fold into one: first and last time and how many. The log is newest first.
    // Two apps taking turns (a recorder and "An app") still fold, each into its own run.
    const runs = [], open = new Map();
    for (const e of done.slice(0, 200)) {
      const k = e.app + "\n" + e.kind, r = open.get(k);
      if (r && e.end != null && r.last.end != null && day(e.start) === day(r.last.start) && r.first.start - e.end < 10 * 60000) { r.first = e; r.n++; continue; }
      const nr = { app: e.app, kind: e.kind, first: e, last: e, n: 1 };
      runs.push(nr); open.set(k, nr);
    }
    let lastDay = "";
    let card = null;
    for (const r of runs.slice(0, 120)) {
      const e = r.first, d = day(e.start);
      if (d !== lastDay) { lastDay = d; card = group1(d); }
      const sub = r.n > 1 ? KIND[r.kind] + ", " + time(e.start) + " to " + time(r.last.end) + ", " + r.n + " times"
        : KIND[e.kind] + ", " + time(e.start) + (e.end == null ? ", in use now" : e.end - e.start < 60000 ? "" : " to " + time(e.end) + " (" + span(e.start, e.end) + ")");
      card.append(line(r.kind, r.app, sub, r.last.end == null));
    }
  }

  // App access (#309): what each app made on the phone may use (shell/app-access.mjs). One switch per kind of data the
  // owner answered for; "Ask again" forgets the app's answers. Built-in apps are never asked and are not listed.
  function renderAccess(r) {
    const card = cards.privacyAccess;
    card.textContent = "";
    const apps = (r && r.apps) || [];
    if (!apps.length) {
      card.append(el("div", "st-pad pv-about", "Apps made on this phone ask before they use your photos, contacts, messages and other data. Their answers show here."));
      return;
    }
    const setAccess = async (app, fam, access) => {
      let res;
      try { res = await api("/api/app-access/apps", { app, fam, access }); } catch (e) { res = null; }
      if (!res || res.ok === false) return { ok: false, error: (res && res.error) || "Could not change it" };
      if (fam === undefined) renderAccess(res);
      return { ok: true };
    };
    for (const a of apps) {
      const head = row(a.name, btn("Ask again", "link", async () => { const x = await setAccess(a.id, undefined, "ask"); if (!x.ok) toast(x.error); }),
        a.fams.filter((f) => f.access === "allow").length ? "Allowed: " + a.fams.filter((f) => f.access === "allow").map((f) => f.label).join(", ") : "Nothing allowed");
      card.append(head);
      for (const f of a.fams) {
        const r1 = row(f.label, toggle(f.access === "allow", (on) => setAccess(a.id, f.fam, on ? "allow" : "deny")));
        r1.style.paddingLeft = "calc(32px * var(--u))";
        card.append(r1);
      }
    }
  }
  const loadAccess = () => api("/api/app-access/apps").then(renderAccess).catch(() => note(cards.privacyAccess, "App access unavailable"));

  // Website notifications (shell/webnotify.mjs, owner 2026-11-25): every site or web app that asked to send
  // notifications, one row each with its answer; a tap opens the site's own page (board #5).
  let webSite = null;                      // the site the per-site page shows (h.open takes no options)
  function renderWebNotify(r) {
    const card = cards.privacyWebNotify;
    card.textContent = "";
    const sites = (r && r.sites) || [];
    if (!sites.length) {
      card.append(el("div", "st-pad pv-about", "Websites and web apps ask before they send notifications. Their answers show here."));
      return;
    }
    for (const s of sites) {
      const b = el("button", "st-row");
      const g = el("div", "grow");
      g.append(el("span", "", s.name), el("span", "dim", siteHint(s)));
      const chev = el("span", "st-chev");
      chev.innerHTML = '<svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg>';
      b.append(g, chev);
      b.onclick = () => { haptic("tick"); webSite = s; if (open) open("webnotify-site"); };
      card.append(b);
    }
  }
  const loadWebNotify = () => api("/api/web-notify/sites").then(renderWebNotify).catch(() => note(cards.privacyWebNotify, "Website notifications unavailable"));

  // One site's page: may it notify (Allow notifications, Ask again), and for a web app that is allowed, how its
  // notifications arrive (notifyd's switches, as on Settings > Notifications > <app>). The model is web-notify-model.js.
  async function loadWebSite() {
    const p = sitePg;
    const s = webSite;
    if (!p || !s) return;
    let apps = [];
    if (s.appId && s.access === "allow") {
      try { const r = await api("/api/notifications/apps"); apps = Array.isArray(r) ? r : (r && r.apps) || []; } catch (e) { /* notifyd down: no switches */ }
    }
    const m = sitePage(s, apps);
    const big = p.body.querySelector(".st-title") || el("div", "st-title");     // kept: smallTitle() watches it
    p.body.textContent = "";
    big.textContent = m.title;
    p.body.append(big);
    const small = p.el.querySelector(".st-ntitle");
    if (small) small.textContent = m.title;
    const card = el("div", "st-card"), g = el("div", "st-group");
    g.append(card); p.body.append(g);
    const setSite = async (access) => {
      let res;
      try { res = await api("/api/web-notify/sites", { origin: s.origin, access }); } catch (e) { res = null; }
      if (!res || res.ok === false) { toast((res && res.error) || "Could not change it"); return { ok: false, said: true }; }
      renderWebNotify(res);
      const now = (res.sites || []).find((x) => x.origin === s.origin);
      if (now) { webSite = now; loadWebSite(); }
      else {                                // forgotten: nothing left to set here
        g.remove();
        p.body.querySelectorAll(".pv-about").forEach((x) => x.remove());
        p.body.append(el("div", "st-pad pv-about", `${m.title} will ask again the next time it wants to send notifications.`));
      }
      return { ok: true };
    };
    card.append(row("Allow notifications", toggle(m.allowed, (on) => setSite(on ? "allow" : "deny")), m.sub));
    for (const sw of m.switches) {
      const r = row(sw.label, toggle(sw.on, async (on) => {
        const rs = await Promise.all(m.notif.ids.map((appId) => api("/api/notifications/app", { appId, [sw.key]: on }).catch(() => null)));
        const bad = rs.find((x) => !x || x.ok === false);
        if (bad) { toast((bad && bad.error) || "Could not save"); return { ok: false, said: true }; }
        return { ok: true };
      }), sw.hint);
      if (sw.disabled) r.classList.add("disabled");
      card.append(r);
    }
    const again = el("div", "st-pad");
    again.append(btn("Ask again", "link", () => setSite("ask")));
    card.append(again);
    if (m.about) p.body.append(el("div", "st-pad pv-about", m.about));
  }
  const sitePg = makePage("webnotify-site", "Website", loadWebSite);

  async function load() {
    trust.load();
    loadAccess();
    loadWebNotify();
    let s, l;
    try { [s, l] = await Promise.all([api("/api/privacy"), api("/api/privacy/log")]); } catch (e) { note(cards.privacyNow, "Privacy unavailable"); return; }
    renderNow(s);
    renderLog(l.items);
    wakeState();
  }

  const p = makePage("privacy", "Privacy", load);
  group("privacyNow", "In use now", p.body);
  group("privacyAgents", "While an agent works", p.body);
  const trust = agentTrustCard(h, cards.privacyAgents);
  group("privacyAccess", "App access", p.body);
  group("privacyWebNotify", "Website notifications", p.body);
  const logHost = el("div");
  p.body.append(logHost);
  group("privacyAbout", "About the dots", p.body);
  const about = cards.privacyAbout;
  // no dots in the status bar since 2026-11-08 (owner): the list here is where camera and microphone use shows
  about.append(el("div", "st-pad pv-about", "A green dot here means an app used a camera, an orange one the microphone. "
    + "The wake word listener is not counted: it hears the phrase on the phone and keeps nothing (Settings, Agents, Voice and wake word)."));
  const clear = btn("Clear history", "link", async () => {
    try { await api("/api/privacy/log/clear", {}); haptic("click"); load(); } catch (e) { toast("Could not clear the history"); }
  });
  about.append(row("History", clear, "Kept on the phone, 200 entries at most"));
  // Diagnostics (passcode, #120): the crash list and the bug report, at the end of Privacy (ui, 11/08)
  if (diagnostics) { group("privacyDiag", "", p.body); cards.privacyDiag.append(diagnostics); }

  // Live while the page is open: the server sends {type:"privacy"} on every change (app.js passes events as phone-event).
  window.addEventListener("phone-event", (e) => {
    const ev = e.detail;
    if (ev && ev.type === "app-access-ask" && ev.done && p.el && p.el.classList.contains("open")) { loadAccess(); return; }
    if (!ev || ev.type !== "privacy") return;
    summary(ev);
    if (p.el && p.el.classList.contains("open")) { renderNow(ev); api("/api/privacy/log").then((l) => renderLog(l.items)).catch(() => {}); }
  });
  api("/api/privacy").then(summary).catch(() => {});
  return { load };
}
