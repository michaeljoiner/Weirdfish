// Mods (mods2 lane, 2026-11-18; docs/MODS.md "The Mods app"). A mod is one personal tweak to how the phone's own screens
// look, kept apart from the stock OS (shell/mods.mjs). The list: Stock look on top (every mod paused, none deleted) with
// the safe-mode note when the phone paused them, then each mod with what it changes and its switch. A mod's page: On,
// what it does, the request that made it, details, its CSS, Duplicate, Save to Downloads, Share, Delete. New mod hands
// off to the ask sheet with "Make a mod that "; More has Import from Downloads, Paste a mod and Export all.
// Live: the `mods` event (a switch elsewhere, an agent, safe mode) redraws what is on screen. Link: #mod=<id>.

const { api, el, sheet, actions, toast, haptic, confirm, push } = window.PK;
const post = (p, body) => api(p, { body: body || {} });
const $ = (id) => document.getElementById(id);
const S = { list: null, err: false };
const PAGE = { home: "Home screen", overlay: "Shade and control center", lock: "Lock screen", status: "Status bar over apps" };
// The data-part hooks (docs/MODS.md "Hooks") in plain words, for "what it changes". Fallback only: load() fills it
// from the registry.
const PART = {
  "status-bar": "status bar", "status-clock": "status bar clock", "status-icons": "status bar icons", battery: "battery icon",
  "battery-percent": "battery percent", "home-pages": "home pages", "app-tile": "app icons", "app-icon": "app icons",
  "app-label": "app names", dock: "dock", "page-dots": "page dots", "nav-pill": "home bar", "search-bar": "search bar",
  "search-field": "search field", settings: "Settings", "notification-shade": "notification shade",
  "notification-card": "notification cards", banner: "banners", banners: "banners", "shade-clock": "shade clock",
  "control-center": "control center", "cc-grid": "control center tiles", "cc-tile": "control center tiles",
  "cc-clock": "control center clock", "lock-clock": "lock screen clock", "lock-date": "lock screen date",
  "lock-status-icons": "lock screen icons", "aod-clock": "always-on clock",
};
const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
// v2 (#281, docs/MODS-V2.md "The Mods app in v2"): what kind each mod is, in plain words, and what its permissions let it do
const KIND = { css: "Look", script: "Adds behaviour", patch: "Changes the OS's code", service: "Runs in the background" };
const kindWords = (m) => (m.kinds && m.kinds.length ? m.kinds : [m.kind || "css"]).map((k) => KIND[k] || cap(k)).join(", ");
const PERM = {};          // filled from the registry
const LEVEL = { A: "Screen code", B: "The phone's server", C: "A system program" };
// app targets (#267): "apps" is every app, "app:notes" the Notes app (its folder name, capitalised)
const appName = (id) => id.replace(/[-_.]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) + " app";
const where = (m) => (m.targets || []).map((t) => PAGE[t] || (t === "apps" ? "Every app" : t.startsWith("app:") ? appName(t.slice(4)) : t)).join(", ");
function changes(m) {
  const w = [...new Set((m.parts || []).map((p) => PART[p]).filter(Boolean))];
  for (const f of m.files || []) w.push(f.name);
  if ((m.kinds || []).includes("service")) w.push("a background program");
  return w.length ? cap(w.slice(0, 3).join(", ") + (w.length > 3 ? " and more" : "")) : where(m);
}
const day = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" }); };
const when = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : day(iso) + ", " + PK.time(d); };
const short = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleDateString([], { month: "short", day: "numeric" }); };
const reasonText = (s) => { const r = String((s && s.reason) || "").trim().replace(/\.$/, ""); return r ? cap(r) : "It stopped working"; };
// On, Off, Waiting for your OK, Turned off (with the reason), Now part of the OS
function stateOf(m) {
  if (!m.enabled && m.suspended && m.suspended.absorbed) return { k: "absorbed", text: "Now part of the OS" };
  if (!m.enabled && m.suspended) return { k: "off", text: "Turned off: " + reasonText(m.suspended) };
  if (!m.enabled && m.needsOk) return { k: "ok", text: "Waiting for your OK" };
  return { k: m.enabled ? "on" : "plain", text: m.enabled ? "On" : "Off" };
}
const offTitle = (s) => (s.by === "update" ? "Turned off after the OS update" : s.by === "start guard" ? "Turned off: " + (s.program || "the phone's server") + " didn't start with it"
  : s.by === "hand" ? "Turned off" : "Turned off by safe mode");
// "Ask the agent to fix it": the ask sheet with the request filled in
function askFix(m, why) {
  haptic("click");
  post("/api/navigate", { view: "ask", text: "Fix my mod “" + m.name + "” (" + m.id + "). " + why + "." }).catch(() => toast("Couldn't open the assistant. Try again."));
}
async function tryAgain(m) {
  haptic("click");
  try { await setOn(m, true); haptic("success"); toast("“" + m.name + "” is back on"); load(); }
  catch (e) { toast(e && e.ok_ ? e.message : "It didn't come back on: " + String((e && e.message) || "try again later").slice(0, 80)); load(); }
}
const agentName = (a) => ({ claude: "Claude Code", opencode: "OpenCode", codex: "Codex", antigravity: "Antigravity" }[a] || cap(String(a)));
const glyph = (name, cls = "") => el("i", { class: "g " + cls, style: "--m:url(ic/" + name + ".png)", "aria-hidden": "true" });
const sw = (on, label, fn) => {
  const i = el("input", { type: "checkbox", class: "pk-switch", "aria-label": label });
  i.checked = !!on;
  i.addEventListener("change", async () => { haptic("click"); const want = i.checked; try { await fn(want); } catch (e) { i.checked = !want; toast(e && e.ok_ ? e.message : "Couldn't change it. Try again."); } });
  return i;
};
// A mod that runs code is on only with the owner's OK for this exact version (#269): switching it on opens the protected
// OK sheet (Allow / Don't allow, or the passcode for deeper access) instead of the plain switch.
const setOn = (m, on) => (on && m.needsOk ? askOk(m) : post("/api/mods/" + encodeURIComponent(m.id) + "/enable", { enabled: on }));
const OK_SAYS = {
  refused: "You said Don't allow. Ask again from here when you want it",
  rate: "Asked too often. Try again in an hour",
  locked: "Unlock the phone to see the OK sheet",
  changed: "It changed while you looked. Review it again",
};
async function askOk(m) {
  let data = {};
  try {
    const r = await fetch("/api/mods/" + encodeURIComponent(m.id) + "/ok", { method: "POST", body: "{}" });
    data = await r.json().catch(() => ({}));
  } catch { data = {}; }
  if (data.ok) { haptic("success"); toast("Allowed, “" + m.name + "” is on"); load(); return data; }
  load();
  const e = new Error(OK_SAYS[data.code] || "Couldn't ask. Try again.");
  e.ok_ = true;
  throw e;
}

// ---------- the list ----------
// The plain names come from the hook registry (GET /api/mods/hooks, shell/mods-hooks.json); PART above is the fallback
// when it can't be read. Asked once, before the first list.
let hooksAsked = null;
const loadHooks = () => hooksAsked || (hooksAsked = api("/api/mods/hooks").then((r) => {
  for (const [k, v] of Object.entries((r && r.parts) || {})) if (v && typeof v.name === "string" && v.name) PART[k] = v.name;
  for (const [k, v] of Object.entries((r && r.permissions) || {})) if (typeof v === "string" && v) PERM[k] = v;
}).catch(() => {}));
async function load() {
  await loadHooks();
  try { S.list = await api("/api/mods"); S.err = false; } catch { S.err = true; }
  render();
  if (detail) detail.refresh();
}

function render() {
  const H = $("home");
  const keep = H.scrollTop;
  H.textContent = "";
  if (!S.list) {
    H.append(el("div", { class: "pk-empty" }, el("b", { text: "Couldn't load your mods" }), "The phone did not answer.",
      el("div", {}, el("button", { class: "pk-btn", text: "Try again", onclick: () => { haptic("click"); load(); } }))));
    return;
  }
  const l = S.list, mods = l.mods || [];
  if (S.err) H.append(el("p", { class: "md-warn", text: "Couldn't refresh. What you see may be out of date." }));
  if (l.update && l.update.checked && Date.now() - new Date(l.update.at) < 3 * 864e5) H.append(updateNote(l.update));
  if (mods.length || l.stock || l.suspended) H.append(stockGroup(l));
  if (!mods.length) { H.append(empty()); return; }
  H.append(el("p", { class: "pk-section-h", text: mods.length === 1 ? "1 mod" : mods.length + " mods" }));
  const g = el("div", { class: "pk-group" });
  for (const m of mods) g.append(modRow(m, l.stock));
  H.append(g);
  H.append(el("p", { class: "md-foot", text: "Mods sit on top of the stock OS. Switching one off brings the stock look of that part back; nothing in the system is changed." }));
  H.scrollTop = keep;
}

// After an update (#276): the check's result line on top of the list for three days
function updateNote(u) {
  const off = (u.suspended || []).length;
  let t = cap(String(u.line || "").replace(/\.?\s*Open Mods$/, "").replace(/^After (?:the|an|this) (?:OS )?update,?\s*/i, "")) + ".";
  if (u.rebased) t += u.rebased === 1 ? " One was fitted to the new version." : ` ${u.rebased} were fitted to the new version.`;
  if (u.absorbed) t += u.absorbed === 1 ? " One is now part of the OS." : ` ${u.absorbed} are now part of the OS.`;
  return el("div", { class: "md-note md-upd" + (off ? "" : " md-calm"), role: "status" },
    el("b", { text: "After the OS update of " + short(u.at) }), el("span", { text: t }));
}

function stockGroup(l) {
  const wrap = el("div", { class: "md-stock" });
  const g = el("div", { class: "pk-group" });
  const detailText = l.forced ? "Started in the stock look: the STOCK file in ~/.local/share/phone/mods is there. Remove it to use your mods."
    : l.stock ? "Every mod is paused. Nothing is deleted." : "Turn on to pause every mod at once. Nothing is deleted.";
  const s = sw(l.stock, "Stock look", async (on) => { const r = await post("/api/mods/stock", { on }); S.list = r && r.mods ? r : S.list; load(); });
  if (l.forced) s.disabled = true;
  g.append(el("div", { class: "pk-row" }, el("div", { class: "pk-main" }, el("div", { class: "pk-label", text: "Stock look" }),
    el("div", { class: "pk-detail md-wrap", text: detailText })), s));
  wrap.append(g);
  if (l.suspended && l.stock) {
    const names = (l.suspended.names || []).map((n) => "“" + n + "”").join(", ");
    wrap.append(el("div", { class: "md-note", role: "status" },
      el("b", { text: "Safe mode paused your mods" }),
      el("span", { text: `On ${when(l.suspended.at)}${names ? " it turned off " + names : ""}, because ${l.suspended.reason}. Turn Stock look off to bring your other mods back.` })));
  } else if (l.suspended && (l.suspended.names || []).length) {
    // v2 (#264): safe mode turned off only the mods it could name; the rest stayed on
    const names = l.suspended.names.map((n) => "“" + n + "”").join(", ");
    wrap.append(el("div", { class: "md-note", role: "status" },
      el("b", { text: l.suspended.names.length > 1 ? "Safe mode turned off some mods" : "Safe mode turned off a mod" }),
      el("span", { text: `On ${when(l.suspended.at)} it turned off ${names}, because ${l.suspended.reason}. Your other mods stayed on.` })));
  }
  return wrap;
}

function modRow(m, stock) {
  const sub = kindWords(m) + " · " + changes(m);
  const st = stateOf(m), shown = ["off", "ok", "absorbed"].includes(st.k);
  const open = el("button", { class: "md-open", "aria-label": m.name + ", " + sub + (shown ? ", " + st.text : ""), onclick: () => { haptic("click"); openMod(m.id); } },
    el("div", { class: "pk-label", text: m.name }), el("div", { class: "pk-detail", text: sub }),
    shown ? el("div", { class: "pk-detail md-state md-st-" + st.k + (st.k === "off" ? " md-bad" : ""), text: st.text }) : null);
  const s = sw(m.enabled, m.name, (on) => setOn(m, on));
  if (stock) s.classList.add("md-dim");
  return el("div", { class: "pk-row md-row" }, open, s);
}

function empty() {
  return el("div", { class: "pk-empty md-empty" }, glyph("brush", "md-big"),
    el("b", { text: "No mods yet" }),
    el("span", { text: "A mod is a small change to how your phone looks, like an orange status bar clock or bigger app names. Ask the assistant for one and it shows up here, where you can switch it off, share it or delete it. The system itself stays as it is." }),
    el("div", {}, el("button", { class: "pk-btn pk-primary", onclick: askForMod }, glyph("sparkle"), el("span", { text: "Ask the assistant to make one" }))),
    el("div", {}, el("button", { class: "pk-link md-link", text: "Import a mod", onclick: () => { haptic("click"); importMenu(); } })));
}

// New mod: the ask sheet on Home with the start of the request in its field (POST /api/navigate {view:"ask"}).
function askForMod() {
  haptic("click");
  post("/api/navigate", { view: "ask", text: "Make a mod that " }).catch(() => toast("Couldn't open the assistant. Try again."));
}

// ---------- one mod ----------
let detail = null;     // the open mod page: {id, refresh, pop}

async function openMod(id) {
  if (detail && detail.id === id) return;
  if (detail) detail.pop();
  const scr = el("section", { class: "md-screen", "aria-label": "Mod" });
  const hdr = el("header", { class: "pk-header" });
  const nav = el("div", { class: "pk-nav" });
  const back = el("button", { class: "pk-back", text: "Mods", onclick: () => PK.back() });
  const navTitle = el("span", { class: "pk-nav-title" });
  nav.append(back, navTitle, el("span", { class: "pk-ib", "aria-hidden": "true" }));
  const title = el("h1", { class: "pk-title md-title" });
  hdr.append(nav, title);
  const body = el("div", { class: "pk-scroll" }, el("div", { class: "pk-skel md-skel" }));
  scr.append(hdr, body);
  PK.collapse(hdr, body);
  const me = { id, refresh: () => fill(), pop: null };
  me.pop = push(scr, { onPop: () => { if (detail === me) detail = null; setHash(""); } });
  detail = me;
  setHash("mod=" + id);

  async function fill() {
    let m = null, gone = false;
    try { m = (await api("/api/mods/" + encodeURIComponent(me.id))).mod; } catch (e) { gone = /no such mod/.test(e.message); }
    if (!m && !gone && !body.querySelector(".md-skel")) return toast("Couldn't refresh this mod");   // keep what is shown
    const keep = body.scrollTop;
    body.textContent = "";
    if (!m) {
      title.textContent = navTitle.textContent = "Mod";
      body.append(el("div", { class: "pk-empty" }, el("b", { text: gone ? "This mod is gone" : "Couldn't load this mod" }), gone ? "It was deleted." : "The phone did not answer.",
        gone ? null : el("div", {}, el("button", { class: "pk-btn", text: "Try again", onclick: () => { haptic("click"); fill(); } }))));
      return;
    }
    requestAnimationFrame(() => { body.scrollTop = keep; });
    title.textContent = navTitle.textContent = m.name;
    const stock = S.list && S.list.stock;
    const g1 = el("div", { class: "pk-group" }, el("div", { class: "pk-row" }, el("div", { class: "pk-main" }, el("div", { class: "pk-label", text: "On" }),
      stock ? el("div", { class: "pk-detail md-wrap", text: "Stock look is on, so this waits until it's off" }) : null), sw(m.enabled, "On", (on) => setOn(m, on))));
    body.append(g1);
    if (m.needsOk) {
      const deep = m.okLevel === 2;
      body.append(el("div", { class: "md-note" },
        el("b", { text: m.okWaiting ? "Waiting for your OK" : "Needs your OK" }),
        el("span", { text: (m.approved ? "It changed since you allowed it. " : "") + (deep
          ? "This mod runs code with full access to the screens it changes, so it asks for your passcode."
          : "This mod runs code in a sandbox. It stays off until you allow it.") + (m.okWaiting ? " The sheet opens when the phone is unlocked." : "") }),
        el("div", {}, el("button", { class: "pk-btn", text: "Review and allow", onclick: async () => {
          haptic("click");
          try { await askOk(m); } catch (e) { toast(e.message); }
        } }))));
    }
    const st = stateOf(m);
    if (st.k === "absorbed") body.append(el("div", { class: "md-note md-calm" }, el("b", { text: "The OS now includes this change" }),
      el("span", { text: `Since the update on ${day(m.suspended.at)} the OS does what this mod did, so it's switched off. You can delete it, or keep it in case that changes.` })));
    else if (st.k === "off") body.append(el("div", { class: "md-note" }, el("b", { text: offTitle(m.suspended) }),
      el("span", { class: "md-bad", text: reasonText(m.suspended) + "." }), el("span", { class: "md-when", text: "On " + when(m.suspended.at) + "." }),
      el("div", { class: "md-btns" }, el("button", { class: "pk-btn", text: "Try again", onclick: () => tryAgain(m) }),
        el("button", { class: "pk-btn", text: "Ask the agent to fix it", onclick: () => askFix(m, reasonText(m.suspended)) }))));
    // hooks an update took away (#276): the mod stays on, parts of it may not show
    if (m.enabled && (m.hooksGone || []).length) body.append(el("div", { class: "md-note md-calm" }, el("b", { text: "Parts of it may not show" }),
      el("span", { text: "The update took away what it changes: " + m.hooksGone.map((h) => PART[h] || h).join(", ") + "." }),
      el("div", { class: "md-btns" }, el("button", { class: "pk-btn", text: "Ask the agent to fix it", onclick: () => askFix(m, "The update took away " + m.hooksGone.join(", ")) }))));
    // what the native status bar over apps can't draw (#268): named in plain words, the mod stays on
    if (m.statusNote) body.append(el("div", { class: "md-note" }, el("b", { text: m.statusNote.text }),
      el("span", { text: "Left out there: " + m.statusNote.left.join(", ") + "." })));
    if (m.description) body.append(el("p", { class: "md-desc", text: m.description }));
    const asked = m.createdBy && m.createdBy.prompt, again = m.updatedBy && m.updatedBy.prompt;
    if (asked) body.append(quote(asked === "Imported" ? "Imported" : "You asked", asked === "Imported" ? null : asked));
    if (again && again !== asked) body.append(quote("Last change", again));
    body.append(el("p", { class: "pk-section-h", text: "Details" }));
    const det = el("div", { class: "pk-group" });
    const kv = (k, v) => v && det.append(el("div", { class: "pk-row md-kv" }, el("div", { class: "pk-label", text: k }), el("div", { class: "md-v", text: v })));
    kv("Kind", kindWords(m));
    kv("Changes", changes({ ...m, parts: [...new Set([...partsOf(m.css), ...scriptParts(m.script)])] }));
    kv("Applies to", where(m));
    kv("Made", day(m.created) + (m.createdBy && m.createdBy.agent ? ", by " + agentName(m.createdBy.agent) : ""));
    if (m.updated && m.updated !== m.created) kv("Changed", day(m.updated));
    kv("OS version", m.osVersion);
    body.append(det);
    reaches(m, body);
    if (m.css || !m.okLevel) {
      body.append(el("p", { class: "pk-section-h", text: "Style rules (CSS)" }));
      body.append(el("div", { class: "pk-group md-cssbox" }, el("pre", { class: "md-css", text: m.css })));
    }
    if (m.script) {
      const sp = (m.bundle || []).find((x) => x.kind === "script") || {};
      body.append(el("p", { class: "pk-section-h", text: sp.access === "page" ? "Code (runs in the screen itself)" : "Code (runs in a sandbox)" }));
      body.append(el("div", { class: "pk-group md-cssbox" }, el("pre", { class: "md-css", text: m.script })));
    }
    if ((m.kinds || []).includes("patch")) body.append(patchView(m));
    if ((m.history || []).length) body.append(historyView(m.history));
    const canDup = !(m.kinds || []).some((k) => k === "patch" || k === "service");
    body.append(el("div", { class: "pk-group md-acts" },
      canDup ? act("Duplicate", "A copy you can change, switched off", async () => {
        const d = await post("/api/mods/" + encodeURIComponent(m.id) + "/duplicate").catch(() => null);
        if (!d || !d.mod) return toast("Couldn't duplicate it. Try again.");
        haptic("success"); toast("Copy made, switched off");
        await load();
        openMod(d.mod.id);
      }) : null,
      act("Save to Downloads", "One file you can keep or send", () => exportMods([m.id], false)),
      act("Share", "Send it to another phone or app", () => exportMods([m.id], true))));
    body.append(el("div", { class: "pk-group md-acts" }, el("button", { class: "pk-row pk-danger", onclick: async () => {
      haptic("warning");
      const ok = await confirm("Delete “" + m.name + "”?", { ok: "Delete mod", danger: true, detail: "It can't be brought back. Save it to Downloads first if you might want it again." });
      if (!ok) return;
      const d = await post("/api/mods/" + encodeURIComponent(m.id) + "/delete").catch(() => null);
      if (!d) return toast("Couldn't delete it. Try again.");
      haptic("success"); toast("Deleted " + m.name);
      me.pop();
      load();
    } }, el("span", { class: "pk-label", text: "Delete mod" }))));
  }
  await fill();
}

// What a mod reaches: the screen parts its css and script use, its permissions, options and background part
const scriptParts = (code) => [...new Set([...String(code || "").matchAll(/\bpart\(\s*["'`]([a-z][a-z0-9-]{0,40})["'`]/g)].map((x) => x[1]))];
function reaches(m, body) {
  const parts = [...new Set([...partsOf(m.css), ...scriptParts(m.script)])];
  const sp = (m.bundle || []).find((x) => x.kind === "script") || null;
  const perms = (sp && sp.permissions) || [];
  const rows = [];
  for (const p of parts) rows.push([PART[p] ? cap(PART[p]) : p, "On the screen"]);
  if ((m.kinds || []).includes("service")) rows.push(["A background program", "Runs while the phone is on", "svc"]);
  if (rows.length) {
    body.append(el("p", { class: "pk-section-h", text: "What it reaches" }));
    const g = el("div", { class: "pk-group" });
    for (const [label, sub, k] of rows) {
      const d = el("div", { class: "pk-detail", text: sub });
      g.append(el("div", { class: "pk-row" }, el("div", { class: "pk-main" }, el("div", { class: "pk-label", text: label }), d)));
      if (k === "svc") api("/api/mods/" + encodeURIComponent(m.id) + "/service").then((r) => { const s = r && r.service; if (s) d.textContent = s.running ? "Running now" : m.enabled ? "Not running" : "Off"; }).catch(() => {});
    }
    body.append(g);
  }
  if (sp) {
    body.append(el("p", { class: "pk-section-h", text: "Permissions" }));
    const g = el("div", { class: "pk-group" });
    if (!perms.length) g.append(el("div", { class: "pk-row" }, el("div", { class: "pk-main" }, el("div", { class: "pk-label", text: "None" }), el("div", { class: "pk-detail md-wrap", text: "It reads and does nothing beyond the screens it changes" }))));
    for (const p of perms) g.append(el("div", { class: "pk-row" }, el("div", { class: "pk-main" }, el("div", { class: "pk-label md-wrap", text: PERM[p] || p }))));
    body.append(g);
  }
  if (Array.isArray(m.optionDefs) && m.optionDefs.length) return optionsBox(m, body);
  const opts = m.options && typeof m.options === "object" ? Object.entries(m.options) : [];
  if (opts.length) {
    body.append(el("p", { class: "pk-section-h", text: "Options" }));
    const g = el("div", { class: "pk-group" });
    for (const [k, v] of opts.slice(0, 20)) g.append(el("div", { class: "pk-row md-kv" }, el("div", { class: "pk-label", text: cap(k.replace(/[-_]+/g, " ")) }), el("div", { class: "md-v", text: typeof v === "string" ? v : JSON.stringify(v) })));
    body.append(g);
  }
}
// Options (#284, docs/MODS-V2.md "Options"): one control per option the mod lists, set live (POST /api/mods/<id>/options:
// the server rebuilds the sheets and the mod's scripts hear `options`). Colour: swatches (the mod's default first);
// number: a slider; switch; choice: a segmented row; text: a field. "Reset to defaults" when one differs.
const SWATCH = [["var(--accent)", "Accent"], ["#ff9f0a", "Orange"], ["#ff453a", "Red"], ["#ffd60a", "Yellow"], ["#30d158", "Green"], ["#64d2ff", "Teal"],
  ["#0a84ff", "Blue"], ["#bf5af2", "Purple"], ["#ff375f", "Pink"], ["#ffffff", "White"], ["#8e8e93", "Grey"]];
function optionsBox(m, body) {
  const vals = { ...(m.optionValues || {}) };
  const head = el("p", { class: "pk-section-h", text: "Options" });
  const g = el("div", { class: "pk-group md-opts" });
  const reset = el("div", { class: "pk-group md-acts", hidden: true }, el("button", { class: "pk-row pk-tap md-act md-reset", onclick: () => send({ reset: true }) }, el("span", { class: "pk-label md-accent", text: "Reset to defaults" })));
  const differs = () => m.optionDefs.some((d) => vals[d.id] !== d.default);
  const redraw = [];
  async function send(b) {
    const r = await post("/api/mods/" + encodeURIComponent(m.id) + "/options", b).catch((e) => { toast(e.message || "Couldn't change it"); return null; });
    if (!r || !r.values) { for (const f of redraw) f(); return; }
    Object.assign(vals, r.values);
    m.optionValues = { ...vals };
    haptic("click");
    for (const f of redraw) f();
  }
  const set = (d, v) => send({ values: { [d.id]: v } });
  for (const d of m.optionDefs) {
    const label = el("div", { class: "pk-label", text: d.name });
    const row = el("div", { class: "pk-row md-opt md-opt-" + d.type, "data-option": d.id });
    if (d.type === "switch") {
      const sw = el("input", { type: "checkbox", class: "pk-switch", "aria-label": d.name });
      sw.addEventListener("change", () => set(d, sw.checked));
      redraw.push(() => { sw.checked = !!vals[d.id]; });
      row.append(el("div", { class: "pk-main" }, label), sw);
    } else if (d.type === "colour") {
      const strip = el("div", { class: "md-swatches", role: "group", "aria-label": d.name });
      const draw = () => {
        const list = [[d.default, "Default"], ...SWATCH.filter(([c]) => c !== d.default)];
        if (!list.some(([c]) => c === vals[d.id])) list.splice(1, 0, [vals[d.id], "Current"]);
        strip.replaceChildren(...list.map(([c, n]) => {
          const b = el("button", { class: "md-swatch" + (c === vals[d.id] ? " pk-on" : ""), "aria-label": n, "aria-pressed": String(c === vals[d.id]), title: n, onclick: () => { if (c !== vals[d.id]) set(d, c); } });
          b.style.setProperty("--sw", c);
          return b;
        }));
      };
      redraw.push(draw);
      row.classList.add("md-opt-col");
      row.append(el("div", { class: "pk-main" }, label), strip);
    } else if (d.type === "number") {
      const out = el("div", { class: "pk-value md-optv" });
      const step = d.step || (d.max - d.min) / 100;
      const range = el("input", { type: "range", class: "md-range", min: String(d.min), max: String(d.max), step: String(step), "aria-label": d.name });
      const show = (v) => { out.textContent = v + (d.unit || ""); };
      range.addEventListener("input", () => show(Number(range.value)));
      range.addEventListener("change", () => set(d, Number(range.value)));
      redraw.push(() => { range.value = String(vals[d.id]); show(vals[d.id]); });
      row.classList.add("md-opt-col");
      row.append(el("div", { class: "md-opt-top" }, label, out), range);
    } else if (d.type === "choice") {
      const seg = el("div", { class: "pk-seg md-seg", role: "group", "aria-label": d.name });
      const btns = d.choices.map((c) => el("button", { text: c.name, "data-value": c.value, onclick: () => { if (c.value !== vals[d.id]) set(d, c.value); } }));
      seg.append(...btns);
      redraw.push(() => { for (const b of btns) { const on = b.dataset.value === vals[d.id]; b.classList.toggle("pk-on", on); b.setAttribute("aria-pressed", String(on)); } });
      row.classList.add("md-opt-col");
      row.append(el("div", { class: "pk-main" }, label), seg);
    } else {
      const inp = el("input", { type: "text", class: "md-optfield", maxlength: String(d.max || 60), "aria-label": d.name, placeholder: d.default || "" });
      inp.addEventListener("change", () => set(d, inp.value));
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter") inp.blur(); });
      redraw.push(() => { if (document.activeElement !== inp) inp.value = vals[d.id] ?? ""; });
      row.classList.add("md-opt-col");
      row.append(el("div", { class: "pk-main" }, label), inp);
    }
    g.append(row);
  }
  redraw.push(() => { reset.hidden = !differs(); });
  for (const f of redraw) f();
  body.append(head, g, reset);
}
// A patch mod's changes per file (GET /api/mods/<id>/changes): the file in plain words, what part of the OS it is, the diff
// One changed file: its plain name, its level, +/- and the diff in color (the mod's page and the import preview)
function fileDiff(f) {
  const pre = el("pre", { class: "md-css md-diff" });
  const lines = String(f.diff || "").split("\n").filter((l) => !/^(diff |index |--- |\+\+\+ )/.test(l));
  for (const l of lines.slice(0, 400)) pre.append(el("span", { class: l.startsWith("@@") ? "md-hunk" : l.startsWith("+") ? "md-add" : l.startsWith("-") ? "md-del" : "", text: l + "\n" }));
  if (lines.length > 400) pre.append(el("span", { class: "md-hunk", text: "… " + (lines.length - 400) + " more lines" }));
  return el("div", { class: "pk-group md-cssbox md-file" },
    el("div", { class: "md-fh" }, el("div", { class: "md-fn", text: cap(f.name || f.path) }),
      el("div", { class: "md-fs" }, el("span", { text: LEVEL[f.level] || "" }), el("span", { class: "md-add", text: "+" + (f.added || 0) }), el("span", { class: "md-del", text: "−" + (f.removed || 0) }))),
    pre);
}
function patchView(m) {
  const box = el("div", { class: "md-patch" }, el("p", { class: "pk-section-h", text: "Changes to the OS's code" }), el("div", { class: "pk-skel md-skel" }));
  api("/api/mods/" + encodeURIComponent(m.id) + "/changes").then((r) => {
    box.replaceChildren(el("p", { class: "pk-section-h", text: "Changes to the OS's code" }));
    const files = (r && r.files) || [];
    if (!files.length) { box.append(el("p", { class: "md-foot", text: "No changed files." })); return; }
    for (const f of files) box.append(fileDiff(f));
  }).catch(() => box.replaceChildren(el("p", { class: "pk-section-h", text: "Changes to the OS's code" }), el("p", { class: "md-warn", text: "Couldn't load the changes." })));
  return box;
}
// Its update history, newest first
const of = (h) => " of " + short(h.at);
const HIST = {
  kept: (h) => (h.update ? "Still worked after the OS update" + of(h) : "Checked and still worked"),
  fitted: (h) => (h.update ? "Fitted to the OS update" + of(h) : "Fitted to the OS as it changed") + (h.restored ? " (its earlier version)" : ""),
  absorbed: (h) => "The OS update" + of(h) + " now includes this change",
  off: (h) => (h.by === "update" || h.update ? "Turned off after the OS update" + of(h) : "Turned off on " + short(h.at)) + ": " + reasonText(h),
};
function historyView(list) {
  const wrap = el("div", {}, el("p", { class: "pk-section-h", text: "Update history" }));
  const g = el("div", { class: "pk-group" });
  for (const h of [...list].reverse().slice(0, 12)) {
    const f = HIST[h.what];
    if (!f) continue;
    g.append(el("div", { class: "pk-row md-hist" }, el("div", { class: "pk-main" }, el("div", { class: "pk-label md-wrap" + (h.what === "off" ? " md-bad" : ""), text: f(h) }),
      el("div", { class: "pk-detail", text: day(h.at) }))));
  }
  wrap.append(g);
  return wrap;
}
const partsOf = (css) => [...new Set([...String(css || "").matchAll(/data-part\s*[~|^$*]?=\s*["']?([a-z][a-z-]{0,40})/g)].map((x) => x[1]))];
function quote(label, text) {
  const q = el("div", { class: "md-quote" }, el("div", { class: "md-qh", text: label }));
  if (text) q.append(el("div", { class: "md-qt", text: "“" + text + "”" }));
  return q;
}
function act(label, sub, run) {
  return el("button", { class: "pk-row md-act", onclick: () => { haptic("click"); run(); } },
    el("div", { class: "pk-main" }, el("div", { class: "pk-label md-accent", text: label }), el("div", { class: "pk-detail", text: sub })));
}

// ---------- export, share, backup, import ----------
async function exportMods(ids, share) {
  try {
    const r = await post("/api/mods/export", { ids: ids || undefined, save: true });
    if (share) { await post("/api/files/share", { paths: [r.path] }); return; }
    haptic("success");
    toast("Saved to Downloads", { action: { label: "Share", run: () => post("/api/files/share", { paths: [r.path] }).catch(() => toast("Couldn't share it")) } });
  } catch (e) { toast((e && e.message) ? String(e.message).slice(0, 120) : share ? "Couldn't share it. Try again." : "Couldn't save it. Try again."); }
}

async function backupAll() {
  try {
    const r = await post("/api/mods/backup", { includeApps: true });
    haptic("success");
    const n = (r.mods || []).length, a = (r.apps || []).length;
    toast(`Backed up ${n} mod${n === 1 ? "" : "s"}${a ? ` and ${a} app${a === 1 ? "" : "s"}` : ""} to Downloads`,
      { action: { label: "Share", run: () => post("/api/files/share", { paths: [r.path] }).catch(() => toast("Couldn't share it")) } });
  } catch (e) { toast((e && e.message) ? String(e.message).slice(0, 120) : "Couldn't back up. Try again."); }
}

async function chooseBackup(dir) {
  const box = el("div", { class: "md-files" }, el("div", { class: "pk-spin" }));
  const s = sheet({ title: dir ? dir.replace(/^.*\//, "") || "Files" : "Choose a backup", body: box });
  const pick = async (f) => {
    haptic("click");
    s.close();
    try {
      const info = await post("/api/mods/backup/inspect", { path: f.path });
      const ok = await confirm(`Restore ${info.mods.length} mod${info.mods.length === 1 ? "" : "s"} and ${info.apps.length} app${info.apps.length === 1 ? "" : "s"}?`, {
        ok: "Restore",
        detail: `From ${info.created ? when(info.created) : f.name}. Restores your mod options, saved data and user apps.`,
      });
      if (!ok) return;
      const r = await api("/api/mods/backup/restore", { body: { path: f.path }, timeout: 90000 });
      haptic("success");
      const rr = r.restored || { mods: [], apps: [] };
      toast(`Restored ${rr.mods.length} mod${rr.mods.length === 1 ? "" : "s"} and ${rr.apps.length} app${rr.apps.length === 1 ? "" : "s"}`);
      load();
    } catch (e) { toast((e && e.message) ? String(e.message).slice(0, 120) : "Couldn't restore that backup"); }
  };
  let places = [], files = [], dirs = [], here = dir;
  try {
    const roots = await api("/api/files/roots");
    places = (roots.places || []).filter((p) => p.exists);
    if (!here) here = (places.find((p) => p.id === "downloads") || {}).path;
    if (here) {
      const l = await api("/api/files/list?path=" + encodeURIComponent(here));
      for (const e of l.entries || []) {
        if (e.n.startsWith(".")) continue;
        if (e.d) dirs.push({ name: e.n, path: here + "/" + e.n });
        else if (/\.(tar\.gz|tgz|phonebackup)$/i.test(e.n)) files.push({ name: e.n, path: here + "/" + e.n, m: e.m, ours: /^weirdfish-backup-/i.test(e.n) });
      }
      files.sort((a, b) => (b.ours - a.ours) || (b.m - a.m));
      dirs.sort((a, b) => a.name.localeCompare(b.name));
    }
  } catch { box.replaceChildren(el("p", { class: "md-sheet-p", text: "Couldn't read your files. Try again." })); return; }
  box.textContent = "";
  if (files.length) {
    const g = el("div", { class: "pk-group" });
    for (const f of files.slice(0, 80)) g.append(el("button", { class: "pk-row", onclick: () => pick(f) },
      el("div", { class: "pk-main" }, el("div", { class: "pk-label md-wrap", text: f.name }), el("div", { class: "pk-detail", text: f.m ? when(new Date(f.m).toISOString()) : "" }))));
    box.append(g);
  } else box.append(el("p", { class: "md-sheet-p", text: "No backup files here. Back up mods & apps makes a weirdfish-backup-*.tar.gz file in Downloads." }));
  const go = (d) => () => { haptic("click"); s.close(); chooseBackup(d); };
  if (dirs.length) {
    const g = el("div", { class: "pk-group" });
    for (const d of dirs.slice(0, 80)) g.append(el("button", { class: "pk-row pk-chev", onclick: go(d.path) }, el("div", { class: "pk-main" }, el("div", { class: "pk-label md-wrap", text: d.name }))));
    box.append(el("p", { class: "pk-section-h", text: "Folders" }), g);
  }
  const other = places.filter((p) => p.path !== here);
  if (other.length) {
    const g = el("div", { class: "pk-group" });
    for (const p of other) g.append(el("button", { class: "pk-row pk-chev", onclick: go(p.path) }, el("div", { class: "pk-main" }, el("div", { class: "pk-label", text: p.name || cap(p.id) }))));
    box.append(el("p", { class: "pk-section-h", text: "Places" }), g);
  }
}

// ---------- import: a preview first, nothing saved before Import (#282) ----------
// src: {blob: text | object} or {path} (a .json file the server reads: Open with Mods, Downloads, the file picker)
const SHARE_MAX = 8 * 1024 * 1024;
const madeLine = (made, yours) => (made && yours && made !== yours ? `Made on OS version ${made.replace(/^shell /, "")}, yours is ${yours.replace(/^shell /, "")}.`
  : made ? `Made on OS version ${made.replace(/^shell /, "")}, the same as yours.` : "");
async function openImport(src, from) {
  haptic("click");
  const scr = el("section", { class: "md-screen md-import", "aria-label": "Import" });
  const hdr = el("header", { class: "pk-header" });
  const nav = el("div", { class: "pk-nav" }, el("button", { class: "pk-back", text: "Mods", onclick: () => PK.back() }), el("span", { class: "pk-nav-title", text: "Import" }),
    el("span", { class: "pk-ib", "aria-hidden": "true" }));
  hdr.append(nav, el("h1", { class: "pk-title md-title", text: "Import" }));
  const body = el("div", { class: "pk-scroll" }, el("div", { class: "pk-skel md-skel" }));
  scr.append(hdr, body);
  PK.collapse(hdr, body);
  const pop = push(scr, { onPop: () => setHash("") });
  let r = null;
  try { r = await api("/api/mods/import/preview", { body: src, timeout: 60000 }); }
  catch (e) {
    body.replaceChildren(el("div", { class: "pk-empty" }, el("b", { text: /not a mods export|no mods/.test(e.message) ? "That isn't a mods file" : "Couldn't read that file" }),
      String(e.message || "").replace(/^not a mods export.*$/, "A mods file comes from Save to Downloads or Share on a mod's page.").slice(0, 160)));
    return;
  }
  const pick = new Set(r.mods.filter((m) => m.ok).map((m) => m.i));
  body.textContent = "";
  if (from) body.append(el("p", { class: "md-sheet-p md-from", text: from }));
  if (r.made) body.append(el("p", { class: "md-desc", text: madeLine(r.made, r.yours) }));
  const many = r.mods.length > 1;
  const go = el("button", { class: "pk-btn pk-primary pk-block md-go" });
  const label = () => { const n = pick.size; go.textContent = n === 1 ? "Import 1 mod" : n ? `Import ${n} mods` : "Nothing to import"; go.disabled = !n; };
  for (const m of r.mods) {
    const card = el("div", { class: "md-imod" + (m.ok ? "" : " md-refused") });
    const head = el("div", { class: "pk-row md-ihead" }, el("div", { class: "pk-main" }, el("div", { class: "pk-label md-wrap", text: m.name }),
      el("div", { class: "pk-detail md-wrap", text: kindWords(m) + (m.ok ? " · " + changes(m) : "") })));
    if (many && m.ok) head.append(sw(true, "Import " + m.name, async (on) => { if (on) pick.add(m.i); else pick.delete(m.i); label(); }));
    card.append(el("div", { class: "pk-group" }, head));
    if (m.description) card.append(el("p", { class: "md-desc", text: m.description }));
    if (!m.ok) {
      card.append(el("div", { class: "md-note" }, el("b", { text: "Can't import this one" }), el("span", { class: "md-bad", text: cap(m.error || "It didn't pass the checks") + "." }),
        m.code === "rebase" ? el("div", { class: "md-btns" }, el("button", { class: "pk-btn", text: "Ask the agent to adapt it",
          onclick: () => { haptic("click"); post("/api/navigate", { view: "ask", text: `Adapt the mod “${m.name}”${src.path ? " in " + src.path : ""} to this phone: ${m.error}.` }).catch(() => toast("Couldn't open the assistant. Try again.")); } })) : null));
      body.append(card);
      continue;
    }
    const kv = (k, v) => v && g.append(el("div", { class: "pk-row md-kv" }, el("div", { class: "pk-label", text: k }), el("div", { class: "md-v", text: v })));
    const g = el("div", { class: "pk-group" });
    if (m.madeOn && m.madeOn !== r.made) kv("Made on OS version", m.madeOn.replace(/^shell /, ""));
    if (m.assets) kv("Pictures and fonts", String(m.assets));
    if (m.service) kv("Background program", `${m.service.files.length} file${m.service.files.length === 1 ? "" : "s"}, up to ${m.service.memoryMB || 150} MB`);
    if (g.childElementCount) card.append(el("p", { class: "pk-section-h", text: "Details" }), g);
    if ((m.rebased || []).length) card.append(el("div", { class: "md-note md-calm" }, el("b", { text: "Fitted to your version of the OS" }),
      el("span", { text: "It was made on another version. Its change to " + m.files.filter((f) => m.rebased.includes(f.path)).map((f) => f.name).join(", ") + " was laid on yours, and the trial build passed." })));
    if (m.permissions.length || m.needsOk) {
      const pg = el("div", { class: "pk-group" });
      if (!m.permissions.length) pg.append(el("div", { class: "pk-row" }, el("div", { class: "pk-main" }, el("div", { class: "pk-label md-wrap", text: "No extra permissions" }))));
      for (const p of m.permissions) pg.append(el("div", { class: "pk-row" }, el("div", { class: "pk-main" }, el("div", { class: "pk-label md-wrap", text: PERM[p] || p }))));
      card.append(el("p", { class: "pk-section-h", text: "Permissions" }), pg);
    }
    if (m.css) card.append(el("p", { class: "pk-section-h", text: "Style rules (CSS)" }), el("div", { class: "pk-group md-cssbox" }, el("pre", { class: "md-css", text: m.css })));
    if (m.script) card.append(el("p", { class: "pk-section-h", text: m.access === "page" ? "Code (runs with full access to the page)" : "Code (runs in a sandbox)" }),
      el("div", { class: "pk-group md-cssbox" }, el("pre", { class: "md-css", text: m.script })));
    if ((m.changes || []).length) { card.append(el("p", { class: "pk-section-h", text: "Changes to the OS's code" })); for (const f of m.changes) card.append(fileDiff(f)); }
    body.append(card);
  }
  label();
  go.onclick = async () => {
    haptic("click");
    go.disabled = true;
    try {
      const d = await api("/api/mods/import", { body: { ...src, ...(many ? { only: [...pick] } : {}) }, timeout: 90000 });
      const n = (d.imported || []).length;
      haptic("success");
      const no = (d.refused || []).length;
      toast((n === 1 ? "Imported 1 mod, switched off" : "Imported " + n + " mods, switched off") + (no ? `; ${no} couldn't come in` : ""));
      await load();
      pop();
      if (n === 1) setTimeout(() => openMod(d.imported[0]), 350);
    } catch (e) { label(); toast("Couldn't import: " + String(e.message || "").slice(0, 80)); }
  };
  body.append(el("p", { class: "md-foot", text: "Imported mods come in switched off. One that runs code asks for your OK when you switch it on. Nothing is saved before you tap Import." }), el("div", { class: "md-acts" }, go));
}
async function importText(text, from) {
  if (text.length > SHARE_MAX) { haptic("warning"); return toast("A mods file is 8 MB at most"); }
  let blob = null;
  try { blob = JSON.parse(text); } catch { blob = null; }
  if (!blob || blob.format !== "weirdfish-mods") { haptic("warning"); return toast("That isn't a mods file"); }
  return openImport({ blob }, from);
}

function importMenu() {
  actions("Import a mod", [
    { label: "Choose a file", detail: "A mods file you saved or were sent", run: () => chooseFile() },
    { label: "Paste", detail: "A mods file copied as text", run: pasteMod },
  ]);
}

// Choose a mods file: Downloads first, then any place or folder in Files; a .phonemod or .json file opens the preview (the server
// reads it by path, so a file up to 8 MB works).
async function chooseFile(dir) {
  const box = el("div", { class: "md-files" }, el("div", { class: "pk-spin" }));
  const s = sheet({ title: dir ? dir.replace(/^.*\//, "") || "Files" : "Choose a mods file", body: box });
  const open = (f) => { haptic("click"); s.close(); openImport({ path: f.path }); };
  let places = [], files = [], dirs = [], here = dir;
  try {
    const roots = await api("/api/files/roots");
    places = (roots.places || []).filter((p) => p.exists);
    if (!here) here = (places.find((p) => p.id === "downloads") || {}).path;
    if (here) {
      const l = await api("/api/files/list?path=" + encodeURIComponent(here));
      for (const e of l.entries || []) {
        if (e.n.startsWith(".")) continue;
        if (e.d) dirs.push({ name: e.n, path: here + "/" + e.n });
        else if (/\.(phonemod|json)$/i.test(e.n)) files.push({ name: e.n, path: here + "/" + e.n, m: e.m, ours: /\.phonemod$|^weirdfish-mods?-/i.test(e.n) });
      }
      files.sort((a, b) => (b.ours - a.ours) || (b.m - a.m));
      dirs.sort((a, b) => a.name.localeCompare(b.name));
    }
  } catch { box.replaceChildren(el("p", { class: "md-sheet-p", text: "Couldn't read your files. Try again." })); return; }
  box.textContent = "";
  if (files.length) {
    const g = el("div", { class: "pk-group" });
    for (const f of files.slice(0, 80)) g.append(el("button", { class: "pk-row", onclick: () => open(f) },
      el("div", { class: "pk-main" }, el("div", { class: "pk-label md-wrap", text: f.name }), el("div", { class: "pk-detail", text: f.m ? when(new Date(f.m).toISOString()) : "" }))));
    box.append(g);
  } else box.append(el("p", { class: "md-sheet-p", text: "No mods files here. A mods file ends in .phonemod (or .json); Save to Downloads on a mod's page makes one." }));
  const go = (d) => () => { haptic("click"); s.close(); chooseFile(d); };
  if (dirs.length) {
    const g = el("div", { class: "pk-group" });
    for (const d of dirs.slice(0, 80)) g.append(el("button", { class: "pk-row pk-chev", onclick: go(d.path) }, el("div", { class: "pk-main" }, el("div", { class: "pk-label md-wrap", text: d.name }))));
    box.append(el("p", { class: "pk-section-h", text: "Folders" }), g);
  }
  const other = places.filter((p) => p.path !== here);
  if (other.length) {
    const g = el("div", { class: "pk-group" });
    for (const p of other) g.append(el("button", { class: "pk-row pk-chev", onclick: go(p.path) }, el("div", { class: "pk-main" }, el("div", { class: "pk-label", text: p.name || cap(p.id) }))));
    box.append(el("p", { class: "pk-section-h", text: "Places" }), g);
  }
}

function pasteMod() {
  const ta = el("textarea", { class: "md-paste", rows: "6", placeholder: "Paste the text of a mods file", "aria-label": "Mods file text", spellcheck: "false", autocapitalize: "off" });
  const go = el("button", { class: "pk-btn pk-primary pk-block", text: "Look at it", onclick: () => {
    const t = ta.value.trim();
    let ok = false;
    try { ok = JSON.parse(t).format === "weirdfish-mods"; } catch { ok = false; }
    if (!ok) { haptic("warning"); return toast("That isn't a mods file"); }
    s.close();
    importText(t);
  } });
  const s = sheet({ title: "Paste a mod", body: el("div", { class: "md-pastebox" }, ta, go) });
  ta.addEventListener("focus", () => setTimeout(() => ta.scrollIntoView({ block: "center" }), 300));
}

// ---------- header ----------
$("new").addEventListener("click", askForMod);
$("more").addEventListener("click", () => {
  haptic("click");
  const has = S.list && S.list.mods && S.list.mods.length;
  actions("Mods", [
    { label: "New mod", detail: "Ask the assistant to make one", run: askForMod },
    { label: "Import a mods file", detail: "One you saved or were sent; you see it before anything changes", run: () => chooseFile() },
    { label: "Paste a mod", detail: "The text of a mods file", run: pasteMod },
    ...(has ? [{ label: "Export all for sharing", detail: "One .phonemod file in Downloads (no personal data)", run: () => exportMods(null, false) }] : []),
    { label: "Back up mods & apps", detail: "Full archive in Downloads with your options, saved data and user apps", run: backupAll },
    { label: "Restore a backup", detail: "Bring back mods and user apps from a backup archive", run: () => chooseBackup() },
  ]);
});
PK.collapse($("hdr"), $("home"));

// ---------- links (#mod=<id>, #import=<path>), live updates ----------
let hashBusy = false;
function setHash(h) { hashBusy = true; try { history.replaceState(null, "", location.pathname + location.search + (h ? "#" + h : "")); } catch { /* ignore */ } hashBusy = false; }
function fromHash() {
  if (hashBusy) return;
  const h = location.hash.slice(1);
  const m = /(?:^|&)mod=([a-z0-9][a-z0-9-]{0,47})/.exec(h);
  if (m) return openMod(m[1]);
  // Open with Mods (bin/phone-mods, the share sheet): #import=<path of a .phonemod or .json file>
  const i = /(?:^|&)import=([^&]+)/.exec(h);
  if (i) { let f = ""; try { f = decodeURIComponent(i[1]); } catch { f = ""; } setHash(""); if (f) openImport({ path: f }, f.replace(/^.*\//, "")); }
}
addEventListener("hashchange", fromHash);

let es = null;
function events() {
  try { if (es) es.close(); } catch { /* ignore */ }
  es = new EventSource("/api/events");
  es.onmessage = (e) => { let ev; try { ev = JSON.parse(e.data); } catch { return; } if (ev && ev.type === "mods") load(); };
  es.onopen = () => { if (S.list) load(); };
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });

load().then(fromHash);
events();
