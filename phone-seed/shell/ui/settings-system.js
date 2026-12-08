// Settings pages for the system: Software update, Storage, Default apps (os lane), Date & time and Reset (#24).
// Called once by settings.js with its builders; adds the nested pages and returns
// summaries() for the root list. Routes: /api/updates*, /api/storage*, /api/defaults,
// /api/browser (docs/API.md). Nothing polls unless a page is open and work is running.

import { choiceRow } from "./choice.js";
import { passcodeEntry } from "./passcode.js";
import { is24, time as timeText, setClock24 } from "./timefmt.js";

export function systemPages(h) {
  const { makePage, group, cards, row, btn, armedBtn, note, el, api, toast, haptic, pages, toggle } = h;
  const post = (path, body) => api(path, body || {});
  const isOpen = (id) => pages[id] && pages[id].el.classList.contains("open");
  const GB = 1073741824;
  const size = (n) => (n == null ? "n/a" : n >= GB ? (n / GB).toFixed(n >= 10 * GB ? 0 : 1) + " GB" : n >= 1048576 ? Math.round(n / 1048576) + " MB" : Math.max(0, Math.round(n / 1024)) + " KB");
  function ago(t) {
    if (!t) return "never";
    const m = Math.max(0, Math.round((Date.now() - t) / 60000));
    if (m < 1) return "just now";
    if (m < 60) return m + " min ago";
    const hr = Math.round(m / 60);
    return hr < 24 ? hr + " h ago" : Math.round(hr / 24) + " d ago";
  }
  const bar = (frac, opacity) => {
    const b = el("div", "st-bar");
    b.style.cssText = "height:4px;border-radius:2px;background:var(--accent);margin-top:6px;opacity:" + (opacity || 0.75) + ";width:" + Math.max(1.5, Math.min(100, frac * 100)) + "%";
    return b;
  };
  // A row whose grey line may wrap (row() keeps it on one line).
  const wrap = (r) => { const d = r.querySelector(".grow .dim"); if (d) d.style.whiteSpace = "normal"; return r; };
  const pad = (card, ...kids) => { const p = el("div", "st-pad"); p.append(...kids); card.append(p); return p; };

  // ---------- software update ----------
  let upTimer = 0;
  async function loadUpdates() {
    loadShellUpd();
    let u;
    try { u = await api("/api/updates"); } catch (e) { note(cards.updates, "Updates unavailable"); return; }
    renderUpdates(u);
    // A check older than 6 h is refreshed when the page opens (needs the network).
    if (u.available && !u.running && !u.checking && (!u.checkedAt || Date.now() - u.checkedAt > 6 * 3600e3)) checkUpdates(true);
    if (u.running || u.pacmanBusy) followUpdate();
  }
  async function checkUpdates(quiet) {
    renderUpdates({ ...(lastUp || {}), checking: true });
    let u;
    try { u = await post("/api/updates/check"); } catch (e) { u = null; }
    if (!u) { if (!quiet) toast("Could not check for updates"); return; }
    if (u.ok === false && !quiet) { haptic("error"); toast(u.error || "Could not check for updates"); }
    renderUpdates({ ...u, checking: false, error: u.ok === false ? u.error : null });
  }
  function followUpdate() {
    clearInterval(upTimer);
    upTimer = setInterval(async () => {
      if (!isOpen("updates")) { clearInterval(upTimer); upTimer = 0; return; }
      let u;
      try { u = await api("/api/updates"); } catch (e) { return; }
      renderUpdates(u);
      if (!u.running && !u.pacmanBusy) {
        clearInterval(upTimer); upTimer = 0;
        // the reason, not a bare "Update failed" (2026-11-18); the full text stays on the page
        if (u.result) { haptic(u.result.ok ? "success" : "error"); toast(u.result.ok ? "Update finished" : "Update failed: " + String(u.result.error || "").replace(/^Nothing was installed\. /, "").slice(0, 90)); }
      }
    }, 1000);
  }
  // The mods check after an update or its undo (#278, result.mods from shell/modscheck.mjs): "All 7 mods still work", or
  // what was turned off and why, with Open Mods.
  function modsRow(card, m) {
    if (!m || !m.line) return;
    const off = (m.suspended || []).length;
    card.append(wrap(row("Mods", off ? btn("Open Mods", "", () => post("/api/navigate", { view: "app", app: "mods" }).catch(() => toast("Could not open Mods"))) : null, m.line)));
  }
  let lastUp = null;
  function renderUpdates(u) {
    lastUp = u;
    const card = cards.updates, list = cards.updList;
    card.textContent = "";
    list.textContent = "";
    if (!u.available) {
      // The server has no package checker (checkupdates, pacman-contrib): plain words, never the shell command (#50).
      card.append(row("Updates", btn("Try again", "", () => checkUpdates(false)), "Updates can't be checked on this phone right now"));
      return;
    }
    const pending = (u.updates || []).filter((x) => !x.ignored);
    // pacman's lock is held (#288): an install is still going, also when the progress below lost track of it (systemd
    // upgrading itself, a server restart). A restart now could leave the phone half updated.
    const still = () => card.append(row("Still installing", null, "Don't restart the phone. It finishes by itself."));
    if (u.pacmanBusy && !u.running) { still(); return; }
    if (u.running) {
      if (u.pacmanBusy) still();
      const pct = u.total ? u.done / u.total : 0;
      const r = row(u.phase || "Working", u.total ? u.done + " of " + u.total : "", u.pkg || "Do not turn the phone off");
      r.querySelector(".grow").append(bar(u.total ? pct : 0.04, 1));
      card.append(r);
      if (u.snapshot) card.append(row("Snapshot", "#" + u.snapshot, "Taken before installing"));
      if (u.log) { const pre = el("pre", "st-log", u.log); pre.style.cssText = "margin:0;padding:10px 16px;font-family:var(--font-mono);font-size:11px;color:var(--text-dim);white-space:pre-wrap;word-break:break-all;max-height:120px;overflow:hidden"; card.append(pre); }
    } else {
      const head = u.checking ? "Checking..." : pending.length ? pending.length + (pending.length === 1 ? " update" : " updates") : "Up to date";
      const ownHolds = new Set(u.holds || []);
      const held = (u.updates || []).filter((x) => x.ignored && !ownHolds.has(x.name)).length;
      card.append(row(head, null, u.error ? "Could not check for updates. Try again in a moment." : "Last checked " + ago(u.checkedAt) + (held ? ". " + held + " held at this phone's own builds" : "")));
      // The daily check (shell/updates.mjs, board #55): on by default, one notification when new updates are ready.
      card.append(row("Check automatically", toggle(u.auto !== false, (on) => post("/api/updates/auto", { on }), "Could not change it"),
        "Once a day, with a notification when updates are ready. Nothing installs by itself."));
      const btns = el("div");
      btns.style.cssText = "display:flex;gap:8px;flex-wrap:wrap";
      btns.append(btn("Check now", "", () => checkUpdates(false)));
      if (pending.length && !u.checking) {
        // armed on the button itself (#131): a re-render inside 4 s draws a new, unarmed button
        const inst = armedBtn("Install " + pending.length, "Tap again to install", "primary", async () => {
          inst.disabled = true;
          inst.textContent = "Starting...";
          let r;
          try { r = await post("/api/updates/install"); } catch (e) { r = { ok: false, error: "the server did not answer" }; }
          if (r.ok === false) { haptic("error"); toast(r.error || "Could not start the update"); }
          loadUpdates();
          followUpdate();
        });
        btns.append(inst);
      }
      pad(card, btns);
      const res = u.result;
      if (res) {
        const when = ago(res.at);
        if (res.ok) {
          const what = res.nothing ? "Nothing to install" : "Installed " + (res.upgraded || []).length + " packages";
          card.append(wrap(row("Last update", when, what + (res.snapshot ? ". Snapshot #" + res.snapshot + " was taken before" : ""))));
          if (res.reboot && !res.undone) card.append(wrap(row("Restart needed", null, "System parts were updated. Restart the phone when it suits you")));
          modsRow(card, res.mods);
        } else {
          card.append(wrap(row("Last update failed", when, String(res.error || "").split("\n").filter((l) => !/^phone-update-/.test(l)).join(" ").slice(0, 400))));
          if (res.detail) {
            // pacman's own last lines, for a report or an agent; closed by default
            const pre = el("pre", "st-log", res.detail);
            pre.hidden = true;
            pre.style.cssText = "margin:0;padding:10px 16px;font-family:var(--font-mono);font-size:11px;color:var(--text-dim);white-space:pre-wrap;word-break:break-all;max-height:200px;overflow:auto";
            const more = btn("Show details", "", () => { pre.hidden = !pre.hidden; more.textContent = pre.hidden ? "Show details" : "Hide details"; });
            pad(card, more);
            card.append(pre);
          }
        }
      }
      // Undo this update (#40): file level on /, the update's own before..after snapshots, a backup snapshot first
      if (res && res.snapshot && !res.nothing) {
        if (res.undone) {
          card.append(wrap(row("Update undone", ago(res.undone.at), res.undone.reverted + " files are back as they were before. Restart the phone so everything runs the old versions"
            + (res.undone.backup ? ". Snapshot #" + res.undone.backup + " has the updated state" : ""))));
        } else {
          const undo = async (force) => {
            let r;
            try { r = await post("/api/updates/undo", { snapshot: res.snapshot, force }); } catch (e) { r = { ok: false, error: "the server did not answer" }; }
            if (r.ok) { haptic("success"); toast("Update undone. Restart the phone when it suits you"); loadUpdates(); return; }
            haptic("error");
            if (r.conflicts) {
              toast(r.conflict_count + (r.conflict_count === 1 ? " file" : " files") + " changed again after the update");
              const again = armedBtn("Undo anyway", "Tap again: later changes to those files are lost", "", () => undo(true));
              pad(card, again);
            } else toast(r.error || "Could not undo the update");
          };
          pad(card, armedBtn("Undo this update", "Tap again to undo it", "", () => undo(false)));
        }
      }
      card.append(wrap(row("How it works", null, "A snapshot is taken first. The kernel is not updated here. The phone never restarts by itself")));
    }
    // Holds (#40): the owner keeps a package at its installed version; the phone's own builds are pinned by the image
    const mine = new Set(u.holds || []);
    const holdBtn = (name, on) => btn(on ? "Hold" : "Release", "", async () => {
      let r;
      try { r = await post("/api/updates/hold", { name, on }); } catch (e) { r = { ok: false, error: "the server did not answer" }; }
      if (r.ok === false) { haptic("error"); toast(r.error || "Could not change it"); return; }
      toast(on ? name + " stays at this version" : name + " updates again with the rest");
      checkUpdates(true);
    });
    for (const x of (u.updates || []).slice(0, 80)) {
      if (mine.has(x.name)) list.append(row(x.name, holdBtn(x.name, false), "Held by you at " + x.from + " (" + x.to + " available)"));
      else if (x.ignored) list.append(row(x.name, x.to, "Pinned, not updated (" + x.from + ")"));
      else list.append(row(x.name, u.running ? x.to : holdBtn(x.name, true), x.to + " from " + x.from));
    }
    const shown = new Set((u.updates || []).map((x) => x.name));
    for (const n of mine) if (!shown.has(n)) list.append(row(n, holdBtn(n, false), "Held by you"));
    if ((u.updates || []).length > 80) list.append(row("And " + (u.updates.length - 80) + " more"));
    cards.updList.parentNode.hidden = !(u.updates || []).length && !mine.size;
  }

  // ---------- shell update (#24, /api/updates/shell): the phone's shell from the publisher's signed git remote ----------
  let shTimer = 0;
  const SH_STATE = {
    current: "Up to date", available: "Update available", unsigned: "Update not signed by the publisher",
    dirty: "The shell has local changes", diverged: "The shell has local commits", error: "Could not check", off: "Off",
  };
  async function loadShellUpd(check) {
    let s;
    try { s = check ? await post("/api/updates/shell/check") : await api("/api/updates/shell"); } catch (e) { s = null; }
    renderShellUpd(s);
    if (s && s.running) followShellUpd();
  }
  function shellAct(label, cls, path, ok) {
    const go = async () => {
      b.disabled = true;
      let r;
      try { r = await post(path); } catch (e) { r = { ok: false, error: "the server did not answer" }; }
      if (r.ok === false) { haptic("error"); toast(r.error || "Could not start"); loadShellUpd(); return; }
      toast(ok);
      renderShellUpd({ configured: true, running: true });
      followShellUpd();
    };
    // a primary action asks for a second tap, armed on the button itself (#131)
    const b = cls === "primary" ? armedBtn(label, "Tap again", cls, go) : btn(label, cls, go);
    return b;
  }
  function renderShellUpd(s) {
    const card = cards.shellUpd;
    card.parentNode.hidden = !(s && s.configured);
    if (!s || !s.configured) return;
    card.textContent = "";
    if (s.running) { card.append(row("Updating the shell...", null, "Parts of the phone's interface restart")); return; }
    const head = s.checking ? "Checking..." : s.state ? (SH_STATE[s.state] || s.state) : "Not checked yet";
    const sub = s.state === "available" ? s.incoming + (s.incoming === 1 ? " change" : " changes") + (s.current ? " after " + s.current.slice(0, 7) : "")
      : s.error ? s.error : "Last checked " + ago(s.checkedAt);
    card.append(wrap(row(head, null, sub)));
    for (const l of (s.log || []).slice(0, 5)) card.append(wrap(row(l.replace(/^\S+ /, ""), null, l.split(" ")[0])));
    const btns = el("div");
    btns.style.cssText = "display:flex;gap:8px;flex-wrap:wrap";
    btns.append(btn("Check now", "", () => { renderShellUpd({ ...s, checking: true }); loadShellUpd(true); }));
    if (s.state === "available") btns.append(shellAct("Update shell", "primary", "/api/updates/shell/install", "Updating the shell"));
    if (s.canUndo) btns.append(shellAct("Undo last update", "", "/api/updates/shell/undo", "Going back"));
    pad(card, btns);
    const res = s.result;
    if (res && res.state === "installed") card.append(wrap(row("Last shell update", null, "From " + res.from + " to " + res.to + (res.reboot ? ". Restart the phone to finish" : ""))));
    else if (res && res.state === "undone") card.append(wrap(row("Last shell update undone", null, "Back at " + res.to)));
    if (res && !res.error) modsRow(card, res.mods);
    else if (res && res.error) card.append(wrap(row("Last shell update failed", null, res.error)));
    adoptRows(card, s);
    card.append(wrap(row("How it works", null, "Only changes signed by the publisher are installed. Nothing is installed while the shell has local changes")));
  }
  // Local changes block updates (#286): phone-mod adopt turns them into patch mods and sets the shell back to the
  // publisher's version. "Look at them" shows the plan (/api/updates/shell/adopt-plan); the button starts it, and the
  // owner confirms it's them on the protected sheet.
  let adoptPlan = null;
  function adoptRows(card, s) {
    const a = s.adopt || {};
    if (a.running) { card.append(wrap(row("Turning local changes into mods...", null, "Confirm it's you when the phone asks"))); followShellUpd(); return; }
    if (a.result) {
      const n = a.result.made.length, f = a.result.failed.length;
      card.append(wrap(row(n ? "Made " + n + (n === 1 ? " mod" : " mods") + " from the shell's local changes" : "No mods were made",
        n ? btn("Open Mods", "", () => post("/api/navigate", { view: "app", app: "mods" }).catch(() => toast("Could not open Mods"))) : null,
        (n ? "They're off until you allow them. " : "") + (f ? f + " could not be made. " : "") + (a.result.backup ? "The old version is kept as " + a.result.backup : ""))));
    } else if (a.error) card.append(wrap(row("Local changes were not turned into mods", null, a.error)));
    if (s.state !== "dirty" && s.state !== "diverged") { adoptPlan = null; return; }
    if (!adoptPlan) {
      card.append(wrap(row("Turn local changes into mods", btn("Look at them", "", async (e) => {
        e.currentTarget.disabled = true;
        let r;
        try { r = await post("/api/updates/shell/adopt-plan"); } catch (x) { r = { ok: false, error: "the server did not answer" }; }
        if (!r.ok) { haptic("error"); toast(r.error || "Could not look at the changes"); renderShellUpd(s); return; }
        adoptPlan = r;
        renderShellUpd(s);
      }), "Keeps what was changed as mods, so updates can install again")));
      return;
    }
    const pl = adoptPlan;
    for (const m of pl.mods) card.append(wrap(row(m.name, null, "A mod from " + m.files.join(", "))));
    const out = pl.left.map((x) => x.path + ": " + x.why).concat(pl.apps.map((x) => "apps/" + x + ": a new app"));
    for (const x of out.slice(0, 6)) card.append(wrap(row("Can't be a mod", null, x)));
    if (out.length > 6) card.append(wrap(row("And " + (out.length - 6) + " more that can't be mods")));
    if (pl.skipped) card.append(wrap(row(pl.skipped + (pl.skipped === 1 ? " document or test" : " documents and tests"), null, "Not needed on the phone; kept with the backup")));
    if (!pl.mods.length && !out.length) { card.append(wrap(row("Nothing to turn into mods"))); return; }
    const b2 = el("div");
    b2.style.cssText = "display:flex;gap:8px;flex-wrap:wrap";
    b2.append(armedBtn(out.length ? "Make the mods, leave the rest out" : "Make the mods", "Tap again", "primary", async () => {
      let r;
      try { r = await post("/api/updates/shell/adopt", { leaveOut: out.length > 0 }); } catch (x) { r = { ok: false, error: "the server did not answer" }; }
      if (r.ok === false) { haptic("error"); toast(r.error || "Could not start"); return; }
      adoptPlan = null;
      renderShellUpd({ ...s, adopt: { running: true } });
    }));
    b2.append(btn("Not now", "", () => { adoptPlan = null; renderShellUpd(s); }));
    pad(card, b2);
    if (out.length) card.append(wrap(row("What's left out", null, "Kept on a backup branch in the shell's history, not on the phone's screen")));
  }
  function followShellUpd() {
    clearInterval(shTimer);
    shTimer = setInterval(async () => {
      if (!isOpen("updates")) { clearInterval(shTimer); shTimer = 0; return; }
      let s;
      try { s = await api("/api/updates/shell"); } catch (e) { return; }   // phone-server may be restarting
      if (s.running || (s.adopt && s.adopt.running)) return;
      clearInterval(shTimer); shTimer = 0;
      renderShellUpd(s);
      if (s.result) { haptic(s.result.error ? "error" : "success"); toast(s.result.error ? "Shell update failed" : "Shell updated"); }
    }, 1500);
  }

  // ---------- storage ----------
  async function loadStorage(refresh) {
    const card = cards.storage;
    let s;
    try { s = await api("/api/storage"); } catch (e) { note(card, "Storage info unavailable"); return; }
    renderStorage(s);
    if (refresh === true || (!s.measuredAt && !s.measuring)) measure();
  }
  async function measure() {
    renderStorage({ ...(lastSt || {}), measuring: true });
    let s;
    try { s = await post("/api/storage/refresh"); } catch (e) { s = null; }
    if (!s) { toast("Could not measure storage"); return; }
    renderStorage(s);
  }
  let lastSt = null;
  function renderStorage(s) {
    lastSt = s;
    const card = cards.storage, cats = cards.storCats;
    card.textContent = "";
    cats.textContent = "";
    const used = s.used, total = s.total;
    const r = row(size(used) + " of " + size(total) + " used", size(s.free) + " free");
    r.querySelector(".grow").append(bar(total ? used / total : 0, 1));
    card.append(r);
    const list = s.categories || [];
    if (s.measuring && !list.length) cats.append(row("Measuring...", null, "Takes up to a minute"));
    const max = Math.max(1, ...list.map((c) => c.bytes));
    for (const c of list) {
      if (c.bytes < 1048576) continue;
      const cr = row(c.name, size(c.bytes));
      cr.querySelector(".grow").append(bar(c.bytes / max));
      cats.append(cr);
    }
    if (list.length) {
      cats.append(wrap(row("Snapshots", s.snapshots != null ? s.snapshots + (s.snapshots === 1 ? " undo point" : " undo points") : "", "They share space with the files above")));
      cats.append(row(s.measuring ? "Measuring..." : "Measured " + ago(s.measuredAt), btn("Refresh", "", () => measure()), "Sizes before compression, so about"));
    }
    const cl = btn("Clear caches", "", async () => {
      cl.disabled = true; cl.textContent = "Clearing...";
      let r;
      try { r = await post("/api/storage/clean"); } catch (e) { r = null; }
      cl.disabled = false; cl.textContent = "Clear caches";
      if (!r || r.ok === false) { haptic("error"); toast("Could not clear caches"); return; }
      haptic("success");
      toast("Freed " + size(r.freed) + (r.skipped && r.skipped.length ? ". Skipped: " + r.skipped.join(", ") : ""));
      loadStorage();
    });
    card.append(wrap(row("Caches", cl, (s.cleanable ? "About " + size(s.cleanable) + ". " : "") + "Browser caches (closed browsers only), thumbnails, old package files")));
    renderStorApps(s);
    renderSuggestions(s);
  }

  // Per app and suggestions (board #79, parity D20). Suggestions are lists to look through: a file leaves only when the
  // owner taps Move to Trash (recoverable in Files), and the Trash empties only on a second tap.
  function renderStorApps(s) {
    const card = cards.storApps;
    card.textContent = "";
    card.parentNode.hidden = !(s.apps && s.apps.length);
    const max = Math.max(1, ...(s.apps || []).map((a) => a.bytes));
    for (const a of (s.apps || []).slice(0, 12)) {
      const r = row(a.name, size(a.bytes), a.kind);
      r.querySelector(".grow").append(bar(a.bytes / max));
      card.append(r);
    }
  }
  const openSugg = new Set();
  function renderSuggestions(s) {
    const card = cards.storSugg, sg = s.suggestions;
    card.textContent = "";
    card.parentNode.hidden = !sg;
    if (!sg) return;
    const list = (key, label, sub, l) => {
      const head = el("button", "st-row st-nav-row");
      head.type = "button";
      const g = el("div", "grow");
      g.append(el("span", "", label), el("span", "dim", l.count ? l.count + (l.count === 1 ? " item, " : " items, ") + size(l.bytes) : sub));
      head.append(g, el("span", "mono-v", l.count ? (openSugg.has(key) ? "Hide" : "Review") : ""));
      head.disabled = !l.count;
      head.onclick = () => { haptic("tick"); openSugg.has(key) ? openSugg.delete(key) : openSugg.add(key); renderSuggestions(lastSt); };
      card.append(head);
      if (!openSugg.has(key)) return;
      for (const it of l.items) {
        const mv = btn("Trash", "", async () => {
          mv.disabled = true;
          let r;
          try { r = await post("/api/storage/trash", { path: it.path }); } catch (e) { r = null; }
          if (!r || r.ok === false) { mv.disabled = false; toast((r && r.error) || "Could not move it"); return; }
          haptic("success"); toast(it.name + " is in the Trash");
          loadStorage();
        });
        mv.setAttribute("aria-label", "Move " + it.name + " to the Trash");
        const r = wrap(row(it.name, mv, size(it.bytes) + " · " + (it.path.replace(/^\/home\/[^/]+\//, "~/").replace(/\/[^/]*$/, "") || "~") + " · " + ago(it.mtime)));
        r.classList.add("st-sugg");
        r.querySelector(".grow").addEventListener("click", () => { haptic("tap"); post("/api/search/open", { path: it.path }).catch(() => toast("Could not open it")); });
        card.append(r);
      }
    };
    list("large", "Large files", "None over 100 MB", sg.large);
    list("old", "Old downloads", "Nothing untouched for 90 days", sg.oldDownloads);
    let armed = 0;
    const empty = btn("Empty", "", async () => {
      if (Date.now() > armed) { armed = Date.now() + 4000; empty.textContent = "Tap again to empty"; haptic("tick");
        setTimeout(() => { if (Date.now() > armed) empty.textContent = "Empty"; }, 4100); return; }
      armed = 0;
      let r;
      try { r = await post("/api/storage/empty-trash"); } catch (e) { r = null; }
      if (!r || r.ok === false) { toast("Could not empty the Trash"); return; }
      haptic("success"); toast("Trash emptied" + (r.freed ? ", " + size(r.freed) + " free again" : ""));
      loadStorage();
    });
    empty.disabled = !sg.trash.bytes;
    card.append(wrap(row("Trash", empty, sg.trash.bytes ? size(sg.trash.bytes) + ". Files keeps it until you empty it" : "Empty")));
  }

  // ---------- default apps ----------
  const BROWSER_NAMES = { phone: "Browser", chromium: "Chromium" };
  // A value row and the choice sheet (choice.js, issue #991); it was a bare <select>.
  const pick = (label, options, current, onPick, sub) => choiceRow({ label, sub, items: options.map((o) => [o.id, o.name]), cur: current, onPick, haptic, none: current || "Not set" });
  async function loadDefaults() {
    const card = cards.defaults;
    let d, b;
    try { [d, b] = await Promise.all([api("/api/defaults"), api("/api/browser").catch(() => null)]); } catch (e) { note(card, "Default apps unavailable"); return; }
    card.textContent = "";
    if (b && b.installed) {
      card.append(pick("Browser", b.installed.map((id) => ({ id, name: BROWSER_NAMES[id] || id })), b.id, async (id) => {
        try { await post("/api/browser", { id }); toast("Browser: " + (BROWSER_NAMES[id] || id)); } catch (e) { toast("Could not change the browser"); }
      }, "Links and web pages"));
    }
    if (b && b.home && Array.isArray(b.home.choices)) {
      // The Browser's new tab page (shell/webapps.mjs browserHome, owner 2026-11-25). The Browser's own menu has the
      // same list plus the field for a custom address; here a custom one shows once it is set.
      const opts = b.home.choices.filter((c) => c.id !== "custom" || c.url)
        .map((c) => ({ id: c.id, name: c.id === "custom" ? c.url.replace(/^https?:\/\//, "").replace(/\/$/, "") : c.name }));
      card.append(pick("New tab page", opts, b.home.kind, async (kind) => {
        let r;
        try { r = await post("/api/browser", { home: { kind } }); } catch (e) { r = null; }
        if (!r || r.ok === false) { haptic("error"); toast("Could not change it"); }
        else toast("New tabs: " + ((opts.find((o) => o.id === kind) || {}).name || kind));
      }, "In Browser. Any other address: Browser menu, New tab page"));
    }
    for (const k of d.kinds || []) {
      card.append(pick(k.name, k.options, k.current, async (app) => {
        let r;
        try { r = await post("/api/defaults", { kind: k.id, app }); } catch (e) { r = null; }
        if (!r || r.ok === false) { haptic("error"); toast("Could not change it"); }
      }));
    }
  }

  // ---------- date & time (board task #24, shell/timezone.mjs) ----------
  // Auto follows where the phone is (Location on); otherwise a searchable list of tzdata's zones. The zone is set by the
  // root helper phone-setup through the server (POST /api/time), never by sudo.
  const zoneName = (z) => String(z || "").replace(/_/g, " ").replace(/\//g, " / ");
  let tzSearch = null, tzTimer = 0, tzCur = "";
  async function loadTime() {
    let t;
    try { t = await api("/api/time?guess=1"); } catch (e) { note(cards.time, "Time zone unavailable"); return; }
    renderTime(t);
  }
  function renderTime(t) {
    const card = cards.time;
    card.textContent = "";
    tzCur = t.zone;
    const auto = toggle(!!t.auto, async (on) => {
      let r;
      try { r = await post("/api/time", { auto: on }); } catch (e) { r = null; }
      if (!r) { haptic("error"); toast("Could not change it"); }
      else if (on && !r.guess) toast(r.locationOn ? "The phone does not know where it is yet" : "Turn Location on for this");
      loadTime();
    });
    const why = !t.locationOn ? "Needs Location on (Settings, Location)"
      : t.guess ? "From your location: " + (t.guess.place ? t.guess.place + ", " : "") + zoneName(t.guess.zone)
      : "From your location, once the phone knows it";
    card.append(wrap(row("Set automatically", auto, why)));
    const now = timeText(new Date());
    card.append(wrap(row("Time zone", now, zoneName(t.zone) + (t.offset ? ", " + t.offset : "") + (t.abbr ? " (" + t.abbr + ")" : ""))));
    // 24-hour time (#150): appearance.clock24; every page and the native status bar follow it (timefmt.js).
    const h24 = toggle(is24(), async (on) => {
      let r;
      try { r = await post("/api/appearance", { clock24: on }); } catch (e) { r = null; }
      if (!r || r.ok === false) { haptic("error"); toast("Could not change it"); } else setClock24(on);   // the broadcast follows
      loadTime();
    });
    card.append(wrap(row("24-hour time", h24, is24() ? "13:00, not 1:00 PM" : "1:00 PM, not 13:00")));
    cards.tzList.parentNode.hidden = !!t.auto;
    if (!t.auto) zones(tzSearch && tzSearch.value ? tzSearch.value : String(t.zone || "").split("/")[0]);
  }
  async function zones(q) {
    const list = cards.tzList;
    if (!tzSearch) {
      tzSearch = el("input", "st-input");
      Object.assign(tzSearch, { type: "search", placeholder: "Search a city, region or country code", autocapitalize: "off", spellcheck: false });
      tzSearch.setAttribute("aria-label", "Search time zones");
      tzSearch.oninput = () => { clearTimeout(tzTimer); tzTimer = setTimeout(() => zones(tzSearch.value || String(tzCur || "").split("/")[0]), 180); };
      const p = el("div", "st-pad");
      p.append(tzSearch);
      list.parentNode.insertBefore(p, list);
    }
    let r;
    try { r = await api("/api/time/zones?q=" + encodeURIComponent(q || "")); } catch (e) { note(list, "Time zones unavailable"); return; }
    list.textContent = "";
    for (const z of r.zones || []) {
      const it = row(zoneName(z.city), z.zone === tzCur ? "Current" : z.offset.replace("UTC", ""), zoneName(z.zone) + (z.comment ? ", " + z.comment : ""));
      it.setAttribute("role", "button");
      it.tabIndex = 0;
      it.onclick = async () => {
        if (z.zone === tzCur) return;
        haptic("tick");
        let res;
        try { res = await post("/api/time", { zone: z.zone }); } catch (e) { res = null; }
        if (!res || res.ok === false) { haptic("error"); toast("Could not set the time zone"); return; }
        toast("Time zone: " + zoneName(z.city));
        loadTime();
      };
      list.append(it);
    }
    if (!(r.zones || []).length) list.append(row("No time zone matches"));
  }

  // ---------- reset (board task #24, shell/setup.mjs, usr/local/sbin/phone-setup) ----------
  // Two steps: what an erase does (the helper's dry run, nothing changes), then the lock screen PIN, or the phone's
  // password when there is no PIN, and a second tap. The helper checks the credential (agents run as the owner, so being
  // in the session is not enough), arms the reset and restarts; the next boot does it before anything else starts.
  async function loadReset() {
    const card = cards.reset;
    card.textContent = "";
    card.append(wrap(row("Erase all content and settings", null, "Apps and their data, photos, notes, messages, Wi-Fi networks, " +
      "Bluetooth pairings, agent sign-ins and every undo snapshot. The phone goes back to how it came and starts its setup again.")));
    pad(card, btn("Erase phone", "danger big", () => resetStep1()));
  }
  async function resetStep1() {
    const card = cards.reset;
    let plan;
    try { plan = await api("/api/system/reset"); } catch (e) { plan = null; }
    card.textContent = "";
    if (!plan || plan.ok === false) { card.append(wrap(row("Reset is not available", null, (plan && plan.error) || "The setup service did not answer"))); return; }
    card.append(wrap(row("This erases everything", null, "It cannot be undone. Save what you want to keep first (Photos, Files and Notes keep it on this phone only).")));
    const back = btn("Cancel", "", () => loadReset());
    const next = btn("Continue", "danger", () => resetStep2(plan.auth));
    const p = pad(card, el("div"));
    p.firstChild.style.cssText = "display:flex;gap:8px";
    p.firstChild.append(back, next);
    // The helper's plan, in the owner's words (its detail lines name the paths and snapper steps; they are in the log).
    const steps = plan.plan || [];
    const snaps = steps.filter((x) => x.step === "snapshots").reduce((n, x) => n + (Number((/delete (\d+)/.exec(x.detail) || [])[1]) || 0), 0);
    const what = [];
    if (steps.some((x) => x.step === "rollback" && / \/home /.test(" " + x.detail))) what.push(["Your files and app data", "Photos, notes, messages, downloads and every app's data"]);
    if (steps.some((x) => x.step === "rollback" && /^\/ /.test(x.detail))) what.push(["Settings and added software", "Back to how the phone came"]);
    if (steps.some((x) => x.step === "clear")) what.push(["Wi-Fi networks and Bluetooth pairings", ""]);
    if (steps.some((x) => x.step === "delete")) what.push(["Agent sign-ins, phone data and caches", ""]);
    if (snaps) what.push([snaps + " undo snapshots", "History and Undo start over"]);
    what.push(["Then the phone restarts", "Into its first-boot setup, as when it was new"]);
    for (const [a1, b1] of what) card.append(wrap(row(a1, null, b1)));
  }
  // The passcode (or, with none set, the phone's password) on the phone's own keypad or letter keys (passcode.js): a
  // plain password field went through the on-screen keyboard, which learns words and must never see it, and a
  // numeric field could not take a passcode of letters (#131). Right: the phone erases itself at once.
  async function resetStep2(auth) {
    const card = cards.reset;
    const pin = auth === "pin";
    let sec = null;
    if (pin) { try { sec = (await api("/api/security")).pin || null; } catch (e) { sec = null; } }
    const digits = pin && sec && sec.kind !== "text" && sec.len > 0;
    card.textContent = "";
    card.append(wrap(row(pin ? "Enter your passcode" : "Enter the phone's password", null,
      pin ? "The lock screen passcode confirms that you are the owner. The phone erases itself as soon as it is right."
        : "The password chosen when the phone was set up confirms that you are the owner. The phone erases itself as soon as it is right.")));
    let entry = null;
    entry = passcodeEntry({ look: "settings", haptic, kind: digits ? "digits" : "text", len: digits ? sec.len : 0,
      title: pin ? "Enter your passcode" : "Enter the phone's password", sub: "To erase this phone", submitLabel: "Erase", cancelLabel: "Cancel",
      onCancel: () => { entry.destroy(); loadReset(); },
      onSubmit: async (code) => {
        let r;
        try {
          const res = await fetch("/api/system/reset", { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify(pin ? { pin: code } : { password: code }) });
          r = await res.json().catch(() => ({ ok: false }));
        } catch (e) { r = { ok: false, error: "The phone server did not answer" }; }
        if (r.ok) {
          entry.destroy();
          card.textContent = "";
          card.append(wrap(row("Restarting to erase", null, "The phone restarts now, erases itself and starts its setup.")));
          return true;
        }
        const wait = Math.ceil((r.retryMs || 0) / 1000);
        if (r.code === "wait" || wait > 0) return { error: "Too many tries", wait: wait || 30 };
        if (r.code === "wrong") return pin ? "Wrong passcode" : "Wrong password";
        entry.destroy(); loadReset(); toast(r.error || "Could not start the reset");
        return true;
      } });
    card.append(entry.el);
    if (sec && sec.retryMs > 0) entry.lockout(Math.ceil(sec.retryMs / 1000), "Too many tries");
    if (entry.focus) entry.focus();
  }

  // ---------- pages ----------
  {
    const p = makePage("updates", "Software update", loadUpdates);
    group("updates", "", p.body);
    group("updList", "Available", p.body);
    group("shellUpd", "Shell", p.body).parentNode.hidden = true;
  }
  {
    const p = makePage("storage", "Storage", loadStorage);
    group("storage", "", p.body);
    group("storCats", "What uses space", p.body);
    group("storApps", "Apps", p.body);
    group("storSugg", "Suggestions", p.body);
  }
  group("defaults", "", makePage("defaults", "Default apps", loadDefaults).body);
  {
    const p = makePage("datetime", "Date & time", loadTime);
    group("time", "", p.body);
    group("tzList", "Time zone", p.body);
  }
  group("reset", "", makePage("reset", "Reset", loadReset).body);

  // Root list summaries: cached values only (no network, no du).
  // the three at once (#131); a missing route keeps its text
  async function summaries(sums) {
    await Promise.all([
      api("/api/time").then((t) => { if (sums.datetime) sums.datetime.textContent = t.auto ? "Automatic" : zoneName(String(t.zone || "").split("/").pop()); }),
      api("/api/updates").then((u) => {
        const n = (u.updates || []).filter((x) => !x.ignored).length;
        if (sums.updates) sums.updates.textContent = u.running ? "Installing" : n ? n + " available" : u.checkedAt ? "Up to date" : "";
      }),
      api("/api/storage").then((s) => { if (sums.storage && s.free != null) sums.storage.textContent = size(s.free) + " free"; }),
    ].map((p) => p.catch(() => {})));
  }
  return { summaries };
}
