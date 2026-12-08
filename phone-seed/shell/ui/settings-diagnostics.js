// Settings > Privacy > Diagnostics (passcode, #120; like iOS's Analytics Data and Android's bug report). The phone's
// crash list from shell/diagnostics.mjs: restarts (Agent 30's collector, #119), apps and services that closed, pages
// whose web view ended. Each row says what happened in plain words; a tap opens the details. "Create bug report"
// saves one file on the phone for a developer (bin/bugreport, privacy-filtered); nothing leaves the phone.
// Called once by settings.js with its builders. Nothing polls: the list is read when the page opens.
import { time as fmtTime } from "./timefmt.js";   // 12 or 24-hour (#150)
import { sshCard } from "./settings-ssh.js";        // SSH on a release image (#44); hidden on a development image

const CSS = `
.dg-raw { font-family: var(--font-mono); font-size: calc(12px * var(--t)); color: var(--text-dim); white-space: pre-wrap;
  word-break: break-word; line-height: 1.45; padding: calc(12px * var(--u)) calc(16px * var(--u)); max-height: 60vh; overflow: auto; }
.dg-about { font-size: calc(13px * var(--t)); color: var(--text-dim); line-height: 1.4; }
.dg-row .grow span, .dg-wrap .grow span { white-space: normal; overflow: visible; text-overflow: clip; }
.dg-go { width: 100%; text-align: left; color: var(--accent); font: inherit; font-size: calc(15px * var(--t)); }
`;

// what each thing is called on the phone (the rest: the record's name, first letter capital)
const NAMES = {
  "phone-server": "The phone's server", "phone-shell": "The home screen", "phone-locker": "The lock screen",
  "phone-agentd": "Agents", "phone-osk": "The keyboard", "phone-rotate": "Auto-rotate", "phone-memd": "Memory manager",
  "phone-steam-touch": "Steam touch controls", "steam-bigpicture": "Steam", "org.chromium": "Chromium", chromium: "Chromium",
  "xdg-desktop-portal-hyprland": "Screen sharing", "xdg-desktop-portal-gtk": "File picker", grim: "Screenshots",
  wireplumber: "Audio", pipewire: "Audio", Hyprland: "The display server", Xwayland: "Old-style apps (Xwayland)",
  shell: "The home screen", lock: "The lock screen",
};
const REBOOT = {
  watchdog: ["The phone froze and restarted itself", "The system stopped responding, so the watchdog restarted it."],
  panic: ["The system crashed and restarted", "The kernel hit an error it could not recover from."],
  hard: ["Restarted by holding the keys", "A forced restart with the buttons, without a shutdown."],
  power: ["Turned off: battery too low", "The power ran out or dropped too low."],
  unknown: ["Restarted, cause unknown", "The phone restarted without shutting down."],
};

export function diagnosticsPage(h) {
  const { makePage, group, cards, row, btn, note, el, api, toast, haptic, navRow, push } = h;
  if (!document.getElementById("dg-css")) { const s = el("style"); s.id = "dg-css"; s.textContent = CSS; document.head.append(s); }
  const time = (t) => fmtTime(new Date(t));
  const day = (t) => {
    const d = new Date(t), today = new Date(); today.setHours(0, 0, 0, 0);
    const diff = Math.round((today - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
    return diff <= 0 ? "Today" : diff === 1 ? "Yesterday" : d.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
  };
  const nameOf = (r) => NAMES[r.name] || (r.name ? r.name.charAt(0).toUpperCase() + r.name.slice(1) : "An app");

  // the plain sentence and the line under it
  function says(r) {
    if (r.kind === "reboot") return REBOOT[r.class] || REBOOT.unknown;
    const n = nameOf(r), again = r.count > 1 ? " (" + r.count + " times)" : "";
    if (r.cause === "memory") return [n + " was closed to free memory" + again, "The phone was running out of memory."];
    if (r.kind === "renderer") {
      return r.cause === "exceeded_memory_limit" ? [n + " reloaded: it used too much memory" + again, "Its page used more memory than allowed and was loaded again."]
        : [n + " reloaded after a crash" + again, "Its page stopped and was loaded again."];
    }
    if (r.cause === "watchdog") return [n + " stopped responding and was restarted" + again, "It stopped answering its health check."];
    if (r.kind === "service") {
      return r.signal ? [n + " crashed and restarted" + again, "It stopped with an error (" + r.signal + ") and started again."]
        : [n + " stopped and restarted" + again, "It quit with an error" + (r.exit != null ? " (code " + r.exit + ")" : "") + " and started again."];
    }
    return [n + " closed unexpectedly" + again, "It stopped with an error" + (r.signal ? " (" + r.signal + ")" : "") + "."];
  }

  let selected = null;
  function render(items) {
    host.textContent = "";
    setCount(items);
    if (!items.length) {
      const g = el("div", "st-group"), c = el("div", "st-card");
      c.append(row("No crashes or unexpected restarts"));
      g.append(c); host.append(g);
      return;
    }
    let lastDay = "", card = null;
    for (const r of items) {
      const d = day(r.t);
      if (d !== lastDay) {
        lastDay = d;
        const g = el("div", "st-group");
        g.append(el("div", "st-label", d));
        card = el("div", "st-card");
        g.append(card); host.append(g);
      }
      const b = el("button", "st-row st-nav-row dg-row");
      b.type = "button";
      const g = el("div", "grow");
      g.append(el("span", "", says(r)[0]), el("span", "dim", time(r.t)));
      b.append(g);
      b.onclick = () => { haptic("tick"); selected = r; push("diagnostics-item"); };
      card.append(b);
    }
  }

  async function load() {
    ssh.load();
    let l;
    try { l = await api("/api/diagnostics"); } catch (e) { host.textContent = ""; const c = group("dgErr", "", host); note(c, "Diagnostics unavailable"); return; }
    render(l.items || []);
  }

  // ---- the list page ----
  const p = makePage("diagnostics", "Diagnostics", load);
  const host = el("div");
  p.body.append(host);
  group("dgReport", "Bug report", p.body);
  const rep = cards.dgReport;
  const repStatus = el("span", "dim", "One file with the logs, for a developer. Saved on the phone, never sent.");
  const repBtn = btn("Create bug report", "", async () => {
    repBtn.disabled = true;
    repBtn.textContent = "Creating\u2026";
    repStatus.textContent = "Collecting the logs; this takes a few seconds.";
    let r = null;
    try { r = await api("/api/diagnostics/bugreport", {}); } catch { r = null; }
    repBtn.disabled = false;
    repBtn.textContent = "Create bug report";
    if (r && r.ok) {
      haptic("success");
      repStatus.textContent = "Saved " + r.path.split("/").pop() + " (" + (r.bytes / 1e6).toFixed(1) + " MB) in bugreports in your home folder. "
        + r.removed + " private values were removed.";
    } else {
      repStatus.textContent = (r && r.error) || "The bug report could not be made.";
      toast(repStatus.textContent);
    }
  });
  // the button on its own row, the explanation (and later the result) under it, so neither is cut off at 360 px
  repBtn.classList.add("dg-go");
  const rb = el("div", "st-row");
  rb.append(repBtn);
  const rg = el("div", "grow");
  rg.append(el("span", "", "Logs from this start and the one before"), repStatus);
  const rr = el("div", "st-row dg-wrap");
  rr.append(rg);
  rep.append(rb, rr);
  const ssh = sshCard({ row, btn, el, api, toast, haptic }, group("dgSsh", "SSH", p.body));
  group("dgAbout", "About diagnostics", p.body);
  cards.dgAbout.append(el("div", "st-pad dg-about", "The phone keeps a short record when it restarts on its own or when an app or "
    + "service stops unexpectedly: the time, what stopped and why. It stays on the phone. Bug reports leave out passwords, "
    + "keys, phone numbers, e-mail addresses and the phone's identity numbers. Agents working on the phone can make and "
    + "read a bug report too, as they can read the phone's logs."));
  // a second tap clears (#131: one tap cleared it, with no way back)
  const clear = (h.armedBtn || ((l, a, c, run) => btn(l, c, run)))("Clear history", "Tap again to clear", "link", async () => {
    try { await api("/api/diagnostics/clear", {}); haptic("click"); load(); } catch (e) { toast("Could not clear the history"); }
  });
  cards.dgAbout.append(row("History", clear, "Apps and services, 50 at most. Restarts are kept for the last 10."));

  // ---- one record ----
  const ip = makePage("diagnostics-item", "Details", loadItem);
  group("dgItem", "", ip.body);
  group("dgItemFacts", "", ip.body);
  const rawHost = el("div");
  ip.body.append(rawHost);
  async function loadItem() {
    const r = selected;
    const c = cards.dgItem, f = cards.dgItemFacts;
    c.textContent = ""; f.textContent = ""; rawHost.textContent = "";
    if (!r) { note(c, "Nothing selected"); return; }
    const [title, sub] = says(r);
    const head = row(title, null, sub);
    head.classList.add("dg-wrap");
    c.append(head);
    const when = new Date(r.t).toLocaleString([], { weekday: "long", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" });
    f.append(row("When", when, r.endedGuess ? "When the phone noticed after starting again; it stopped shortly before" : undefined));
    if (r.kind === "reboot") {
      if (r.temps && (r.temps.cpu != null || r.temps.batt != null)) {
        const ago = r.env_age_s != null ? ", " + Math.round(r.env_age_s) + "\u00a0s before" : "";
        const t = [r.temps.cpu != null ? "processor " + r.temps.cpu + " \u00b0C" : "", r.temps.gpu != null ? "graphics " + r.temps.gpu + " \u00b0C" : "",
          r.temps.batt != null ? "battery " + r.temps.batt + " \u00b0C" : ""].filter(Boolean).join(", ");
        f.append(row("Temperature", null, t + ago));
      }
      if (r.battery != null) f.append(row("Battery", r.battery + "%"));
      if (r.running && r.running.length) f.append(row("Running", null, r.running.join(", ")));
    for (const x of f.children) x.classList.add("dg-wrap");
    } else {
      if (r.exe) f.append(row("Program", null, r.exe));
      else if (r.unit) f.append(row("Service", null, r.unit));
      if (r.count > 1) f.append(row("Times", String(r.count), "Within 10 minutes of each other; the time above is the last one"));
    }
    // the raw cause and (for a restart) the end of that start's log, only on request
    const g = el("div", "st-group"), card = el("div", "st-card");
    g.append(el("div", "st-label", "Technical details"));
    g.append(card);
    rawHost.append(g);
    const show = btn("Show", "link", async () => {
      show.disabled = true;
      let d = null;
      try { d = await api("/api/diagnostics/item?id=" + encodeURIComponent(r.id)); } catch { d = null; }
      card.textContent = "";
      const raw = [r.reason || "", r.signal ? "signal " + r.signal : "", r.exit != null ? "exit " + r.exit : "", r.unit ? "unit " + r.unit : "",
        r.core ? "core dump: coredumpctl info " + r.core : ""].filter(Boolean).join("\n");
      card.append(el("div", "dg-raw", raw || "No more detail was recorded."));
      if (d && d.ok && d.tail) card.append(el("div", "dg-raw", "Last log lines before the restart (private values removed):\n\n" + d.tail));
    });
    card.append(row("Cause and last log lines", show));
  }

  // the entry row for the end of the Privacy page (ui, 11/08): "Diagnostics", and how many this week
  const entry = navRow("Diagnostics", "\u00a0", "diagnostics");
  const entryV = entry.querySelector(".mono-v");
  function setCount(items) {
    const week = items.filter((r) => Date.now() - r.t < 7 * 86400000).length;
    if (entryV) entryV.textContent = week ? week + " this week" : "";
  }
  api("/api/diagnostics").then((l) => setCount(l.items || [])).catch(() => {});
  return { load, entry };
}
