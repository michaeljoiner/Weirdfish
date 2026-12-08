// Settings > Accounts (ui lane, board #82; server shell/accounts.mjs, docs/ACCOUNTS.md). The accounts whose contacts
// and calendars stay in step with this phone: Google (signed in on Google's own page in the browser) and any CalDAV and
// CardDAV server (Nextcloud, Fastmail, iCloud with an app password, a home Radicale). Each account opens on its own page
// (push("account", {id})): Contacts and Calendars switches, Sync now, its state, a new password when the server
// stopped taking the old one, and Remove (keeping its contacts on the phone or not). "New contacts" picks where contacts
// made on the phone go. Routes: GET /api/accounts, POST /api/accounts/{add,update,remove,sync,new-contacts},
// /api/accounts/google/{client,start}; POST /api/open {url} shows Google's sign-in page. Called once by settings.js.
import { choiceRow } from "./choice.js";
import { secretBox } from "./pwfield.js";

const CSS = `
.ac-about { font-size: calc(13px * var(--t)); color: var(--text-dim); line-height: 1.4; padding: calc(12px * var(--u)) calc(16px * var(--u)); }
.ac-err { color: var(--danger); }
.ac-add { color: var(--accent); }
.ac-busy { color: var(--text-dim); font-size: calc(13px * var(--t)); }
#confirm-sheet.ac-sheet .st-input { flex: none; width: 100%; box-sizing: border-box; user-select: text; -webkit-user-select: text; }
#confirm-sheet.ac-sheet .ac-fields { display: flex; flex-direction: column; gap: calc(8px * var(--u)); }
#confirm-sheet.ac-sheet .ac-err { font-size: calc(14px * var(--t)); }
#confirm-sheet.ac-sheet .ac-steps { margin: 0; padding-left: calc(20px * var(--u)); font-size: calc(13px * var(--t)); color: var(--text-dim-2); line-height: 1.45; }
`;

export function accountsPage(h) {
  const { makePage, group, cards, row, toggle, el, api, toast, haptic, sums, open } = h;
  if (!document.getElementById("ac-css")) { const s = el("style"); s.id = "ac-css"; s.textContent = CSS; document.head.append(s); }
  const root = makePage("accounts", "Accounts", loadRoot);
  group("acList", "", root.body);
  group("acAdd", "", root.body);
  group("acNew", "", root.body);
  group("acAbout", "", root.body);
  makePage("account", "Account", loadAcct);

  const CHEV = '<svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg>';
  const wrap = () => document.getElementById("confirm"), sheet = () => document.getElementById("confirm-sheet");
  const openSheet = () => { const s = sheet(); s.textContent = ""; s.className = "ac-sheet"; wrap().hidden = false; return s; };
  const closeSheet = () => { wrap().hidden = true; sheet().className = ""; };
  const ago = (t) => {
    if (!t) return "";
    const m = Math.round((Date.now() - t) / 60000);
    return m < 1 ? "just now" : m < 60 ? m + " min ago" : m < 1440 ? Math.round(m / 60) + " h ago" : new Date(t).toLocaleDateString([], { month: "short", day: "numeric" });
  };
  const state = (a) => a.syncing ? "Syncing" : a.waiting ? "Needs passcode" : a.signin ? "Sign in again" : a.error ? "Not synced" : a.lastSync ? "Synced " + ago(a.lastSync) : "Not synced yet";
  const what = (a) => [a.contacts ? "Contacts" : "", a.calendars ? "Calendars" : "", a.reminders ? "Reminders" : ""].filter(Boolean).join(", ") || "Nothing syncs";
  function navRow(label, sub, value, onTap, cls) {
    const r = el("button", "st-row st-nav-row");
    r.type = "button";
    const g = el("div", "grow");
    g.append(el("span", cls || "", label));
    if (sub) g.append(el("span", "dim", sub));
    const v = el("span", "mono-v", value || ""), c = el("span", "st-chev");
    c.innerHTML = CHEV;
    r.append(g, v, c);
    r.onclick = () => { haptic("tick"); onTap(); };
    return r;
  }
  function button(label, cls, fn) {
    const b = el("button", "st-btn " + cls, label);
    b.type = "button";
    b.onclick = () => { haptic("tick"); fn(); };
    return b;
  }
  // a question on the sheet: resolves true for OK
  function ask(title, text, ok) {
    return new Promise((resolve) => {
      const s = openSheet();
      // a tap on the scrim or a swipe down closes the sheet without a button (app.js): that is a Cancel, or the
      // toggle that asked stays flipped
      let mo = null;
      const done = (v) => { if (mo) { mo.disconnect(); mo = null; } resolve(v); };
      const col = el("div", "rm-actions");
      col.append(button(ok, "danger big", () => { closeSheet(); done(true); }), button("Cancel", "link big", () => { closeSheet(); done(false); }));
      s.append(el("div", "c-title", title), el("div", "c-text", text), col);
      mo = new MutationObserver(() => { if (wrap().hidden || !s.contains(col)) done(false); });
      mo.observe(wrap(), { attributes: true, attributeFilter: ["hidden"] });
      mo.observe(s, { childList: true });
    });
  }
  function input(label, type, value) {
    const i = el("input", "st-input");
    Object.assign(i, { type: type || "text", placeholder: label, autocapitalize: "off", spellcheck: false, value: value || "" });
    i.setAttribute("autocomplete", "off");
    i.setAttribute("aria-label", label);
    return i;
  }
  async function get() { try { const r = await api("/api/accounts"); return r && r.ok !== false ? r : null; } catch { return null; } }
  function summary(d) { if (sums.accounts && d) sums.accounts.textContent = d.accounts.length ? String(d.accounts.length) : ""; }

  // while a sync runs (or a Google sign-in waits in the browser), look again every 2 s
  let poll = 0, waitGoogle = 0;
  function again(fn, d) {
    clearTimeout(poll);
    const busy = d && d.accounts.some((a) => a.syncing);
    if (busy || Date.now() < waitGoogle) poll = setTimeout(fn, 2000);
  }
  const shown = (id) => { const p = h.pages && h.pages[id]; return !p || p.el.classList.contains("open"); };

  // ---- the list ----
  async function loadRoot() {
    const d = await get();
    const list = cards.acList, add = cards.acAdd, nw = cards.acNew;
    list.textContent = ""; add.textContent = ""; nw.textContent = ""; cards.acAbout.textContent = "";
    if (!d) { list.append(row("Accounts unavailable")); return; }
    summary(d);
    if (!d.accounts.length) list.parentElement.hidden = true;
    else {
      list.parentElement.hidden = false;
      for (const a of d.accounts) list.append(navRow(a.name, a.user || what(a), state(a), () => open("account", { id: a.id })));
    }
    add.append(navRow("Add account", "", "", addSheet, "ac-add"));
    const withBooks = d.accounts.filter((a) => a.contacts);
    if (withBooks.length) {
      nw.append(choiceRow({ label: "New contacts", sub: "Where contacts made on this phone go", title: "New contacts",
        items: [[null, "This phone only"], ...withBooks.map((a) => [a.id, a.name, a.user])], cur: d.newContacts, haptic,
        onPick: async (id) => { const r = await api("/api/accounts/new-contacts", { id }).catch(() => null); if (!r || r.ok === false) toast((r && r.error) || "Couldn't change it"); } }));
    }
    nw.parentElement.hidden = !withBooks.length;
    cards.acAbout.append(el("div", "ac-about", "Contacts and calendars of these accounts stay the same here and on their server, both ways. When something changed in both places, the server's copy is kept. Passwords stay on this phone."));
    if (shown("accounts")) again(loadRoot, d);
  }

  function addSheet() {
    const s = openSheet();
    const list = el("div", "ch-list");
    const item = (label, sub, fn) => { const r = el("button", "ch-row"); r.type = "button"; const g = el("div", "grow"); g.append(el("span", "", label), el("span", "dim", sub)); r.append(g, el("span", "ch-check")); r.onclick = () => { haptic("tick"); fn(); }; return r; };
    list.append(item("Google", "Contacts and Google Calendar", googleSheet), item("Other", "CalDAV and CardDAV: Nextcloud, Fastmail, iCloud, a home server", davSheet));
    s.append(el("div", "c-title", "Add account"), list, button("Cancel", "link big", closeSheet));
  }

  // ---- a CalDAV and CardDAV server ----
  function davSheet() {
    const s = openSheet();
    const url = input("Server, like dav.example.com", "url"), user = input("User name"), pass = input("Password", "password"), name = input("Description (optional)");
    url.setAttribute("inputmode", "url");
    const err = el("div", "c-text ac-err"); err.hidden = true;
    const go = button("Sign in", "primary big", async () => {
      if (!url.value.trim()) { url.focus(); return; }
      if (!user.value.trim()) { user.focus(); return; }
      if (!pass.value) { pass.focus(); return; }
      go.disabled = true; go.textContent = "Signing in...";
      err.hidden = true;
      let r;
      try { r = await api("/api/accounts/add", { url: url.value.trim(), user: user.value.trim(), pass: pass.value, name: name.value.trim() }); } catch (e) { r = { ok: false, error: e.message }; }
      go.disabled = false; go.textContent = "Sign in";
      if (r && r.ok !== false) { haptic("success"); closeSheet(); toast("Added " + r.account.name); loadRoot(); return; }
      err.textContent = (r && r.error) || "Couldn't sign in";
      err.hidden = false;
      haptic("error");
    });
    const f = el("div", "ac-fields");
    f.append(url, user, secretBox(pass).box, name);   // the eye: #66
    const col = el("div", "rm-actions");
    col.append(go, button("Cancel", "link big", closeSheet));
    s.append(el("div", "c-title", "CalDAV and CardDAV"),
      el("div", "c-text", "The server's address, or the address its settings give for calendar apps. For iCloud and Fastmail, make an app password there first."),
      f, err, col);
  }

  // ---- Google ----
  async function googleSheet() {
    const d = await get();
    if (d && d.google.ready) return googleStart();
    const s = openSheet();
    const id = input("Client ID"), secret = input("Client secret");
    const err = el("div", "c-text ac-err"); err.hidden = true;
    const steps = el("ol", "ac-steps");
    for (const t of ["In Google Cloud Console, make a project and turn on the CardDAV API and the CalDAV API.",
      "Under OAuth consent screen, add yourself as a test user.",
      "Under Credentials, create an OAuth client ID of type Desktop app.",
      "Copy its client ID and client secret here."]) steps.append(el("li", "", t));
    const go = button("Continue", "primary big", async () => {
      if (!id.value.trim()) { id.focus(); return; }
      const r = await api("/api/accounts/google/client", { clientId: id.value.trim(), clientSecret: secret.value.trim() }).catch((e) => ({ ok: false, error: e.message }));
      if (!r || r.ok === false) { err.textContent = (r && r.error) || "Couldn't keep it"; err.hidden = false; haptic("error"); return; }
      googleStart();
    });
    const f = el("div", "ac-fields");
    f.append(id, secret);
    const col = el("div", "rm-actions");
    col.append(go, button("Cancel", "link big", closeSheet));
    s.append(el("div", "c-title", "Google"), el("div", "c-text", "Google lets a phone like this one sign in through an OAuth client of your own. It takes a few minutes, once:"), steps, f, err, col);
  }
  async function googleStart() {
    const r = await api("/api/accounts/google/start", {}).catch((e) => ({ ok: false, error: e.message }));
    if (!r || r.ok === false) { toast((r && r.error) || "Couldn't start the sign-in"); return; }
    closeSheet();
    const o = await api("/api/open", { url: r.url }).catch(() => null);
    if (!o || o.ok === false) { toast("Couldn't open the browser"); return; }
    waitGoogle = Date.now() + 10 * 60000;          // the page checks for the new account while the sign-in is open
    loadRoot();
  }

  // ---- one account ----
  let cur = null;
  async function loadAcct(opts) {
    if (opts && opts.id) cur = opts.id;
    const pg = h.pages && h.pages.account;
    if (!cur || !pg) return;
    const d = await get();
    const body = pg.body;
    const big = body.querySelector(".st-title") || el("div", "st-title");
    body.textContent = "";
    body.append(big);
    const card = (label) => { const g = el("div", "st-group"); if (label) g.append(el("div", "st-label", label)); const c = el("div", "st-card"); g.append(c); body.append(g); return c; };
    const a = d && d.accounts.find((x) => x.id === cur);
    if (!a) { card("").append(row("This account is gone")); return; }
    summary(d);
    big.textContent = a.name;
    const small = pg.el.querySelector(".st-ntitle");
    if (small) small.textContent = a.name;
    const send = async (path, b) => {
      let r; try { r = await api(path, b); } catch (e) { r = { ok: false, error: e.message }; }
      if (!r || r.ok === false) { toast((r && r.error) || "Couldn't change it"); return null; }
      return r;
    };

    const who = card("");
    who.append(row(a.user || a.name, null, a.server));
    if (a.signin && a.kind === "dav") {
      const pass = input("New password", "password");
      const set = button("Sign in", "primary", async () => { if (!pass.value) { pass.focus(); return; } if (await send("/api/accounts/update", { id: a.id, pass: pass.value })) { toast("Signing in"); loadAcct(); } });
      const r2 = el("div", "st-row");
      r2.append(secretBox(pass).box, set);   // the eye: #66
      who.append(row("The server stopped taking the password", null), r2);
    } else if (a.signin) who.append(navRow("Sign in to Google again", "Google signed this phone out", "", googleStart, "ac-add"));
    // its sign-in is in the Passwords vault, which opens with the passcode once after a restart (docs/ACCOUNTS.md)
    if (a.waiting) who.append(row("Waiting for your passcode", null, "Since the phone restarted, this account's sign-in is locked in the vault. Unlock the phone with your passcode once and syncing starts again."));

    const sync = card("Sync");
    const books = a.books.reduce((n, b) => n + (b.count || 0), 0);
    sync.append(row("Contacts", toggle(a.contacts, async (v) => {
      if (!v && !(await ask("Turn off Contacts?", "The contacts of " + a.name + " leave this phone. They stay on the server.", "Turn off"))) { loadAcct(); return; }
      await send("/api/accounts/update", { id: a.id, contacts: v }); loadAcct();
    }), a.contacts ? books + (books === 1 ? " contact" : " contacts") : ""));
    sync.append(row("Calendars", toggle(a.calendars, async (v) => {
      if (!v && !(await ask("Turn off Calendars?", "The calendars of " + a.name + " leave this phone. They stay on the server.", "Turn off"))) { loadAcct(); return; }
      await send("/api/accounts/update", { id: a.id, calendars: v }); loadAcct();
    }), a.calendars ? a.calendarCount + (a.calendarCount === 1 ? " calendar" : " calendars") : ""));
    // to-do lists over CalDAV (issue #1028); Google keeps its tasks outside CalDAV, so no row for it
    if (a.kind !== "google") sync.append(row("Reminders", toggle(a.reminders, async (v) => {
      if (!v && !(await ask("Turn off Reminders?", "The reminders lists of " + a.name + " leave this phone. They stay on the server.", "Turn off"))) { loadAcct(); return; }
      await send("/api/accounts/update", { id: a.id, reminders: v }); loadAcct();
    }), a.reminders ? (a.listCount ? a.listCount + (a.listCount === 1 ? " list" : " lists") : "No lists on the server yet") : ""));
    const now = button(a.syncing ? "Syncing..." : "Sync now", "", async () => {
      now.disabled = true; now.textContent = "Syncing...";
      await send("/api/accounts/sync", { id: a.id });
      loadAcct();
    });
    now.disabled = !!a.syncing;
    sync.append(row(a.error && !a.syncing ? "Last sync failed" : "Last sync", now, a.error && !a.syncing ? a.error : a.lastSync ? ago(a.lastSync) : "Not yet"));
    if (a.error && !a.syncing) sync.lastChild.querySelector(".dim").classList.add("ac-err");

    card("").append(row("Remove account", button("Remove", "danger", () => removeSheet(a)), "From this phone only"));
    if (shown("account")) again(loadAcct, d);
  }

  function removeSheet(a) {
    const s = openSheet();
    const go = async (keep) => {
      const r = await api("/api/accounts/remove", { id: a.id, keep }).catch((e) => ({ ok: false, error: e.message }));
      closeSheet();
      if (!r || r.ok === false) { toast((r && r.error) || "Couldn't remove it"); return; }
      haptic("success");
      toast("Removed " + a.name);
      if (h.back) h.back(); else loadRoot();
    };
    const col = el("div", "rm-actions");
    col.append(button("Remove, keep contacts here", "primary big", () => go(true)), button("Remove with its contacts", "danger big", () => go(false)), button("Cancel", "link big", closeSheet));
    s.append(el("div", "c-title", "Remove " + a.name + "?"), el("div", "c-text", "Nothing is deleted on the server. Its calendars leave this phone. Its contacts can stay here as contacts of this phone."), col);
  }

  return { summary: () => get().then(summary) };
}
