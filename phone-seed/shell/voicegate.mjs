// The voice brain's gate on untrusted text (board #139 item 2; design: docs/design/untrusted-text.md).
// A voice conversation is tainted once text other people wrote reaches the brain (a screen read, a web search, a
// notification). While it is tainted, a call that acts outside the phone or weakens it needs the owner: the
// authenticated Confirm sheet, or (for the milder ones, when no sheet can show) a plain spoken yes within 60 s.
// Pure logic plus a small state; assistant.mjs owns one gate per voice conversation and wires in the sheet.

// Every voice tool's class. A tool missing here is "outward": a new tool is gated until someone classifies it.
//   read: trusted answers; taint: answers with other people's text; local: on the phone, reversible;
//   local+taint: phone-use steps (local actions that answer with the screen); outward: gated while tainted.
export const CLASS = {
  device_status: "read", list_apps: "read", alarms_and_timers: "read", weather: "read", now: "read", get_location: "read", load_tools: "read",
  notifications: "taint", running_apps: "taint", lookup_place: "taint", screen_read: "taint", screen_look: "taint", task_status: "taint",
  set_level: "local", timer_set: "local", timer_cancel: "local", alarm_set: "local", media: "local", screenshot: "local", app_check: "read",
  open_app: "local+taint", tap: "local+taint", tap_sequence: "local+taint", scroll: "local+taint", swipe: "local+taint", navigate: "local+taint", screen_act: "local+taint",
  set_toggle: "local", notes: "taint",
  type_text: "outward+taint", open_url: "outward+taint",
  phone_task: "outward", undo_last_change: "outward",
};
// OpenCode's own tools the brain has (agents.mjs voiceConfig): websearch taints; webfetch is not offered (an outward
// channel the phone tools cannot gate).
export const BRAIN_TAINT = new Set(["websearch", "webfetch"]);
const SAFE_TOGGLES = new Set(["wifi", "dnd", "flashlight", "mute", "battery_saver", "night_light", "auto_rotate", "auto_brightness"]);
const OFF_SAFE_TOGGLES = new Set(["location", "bluetooth"]);
// Calls a spoken yes can never approve: a shell with sudo, or undoing the owner's work.
const SHEET_ONLY = new Set(["phone_task", "undo_last_change"]);

// What a call is, with its arguments: {gate: bool, taints: bool}
export function classify(tool, args = {}) {
  const c = CLASS[tool] || "outward";
  let gate = c.startsWith("outward"), taints = c.includes("taint");
  if (tool === "notes") { gate = args.action === "create" || args.action === "append"; taints = !gate; }
  if (tool === "screen_act") { gate = args.action === "type"; taints = true; }
  // a switch passes only when it is known to be harmless either way; turning Location or Bluetooth on opens the phone
  // up, and a switch added later (a hotspot, ssh, a developer option) is gated until someone lists it here
  if (tool === "set_toggle") gate = !(SAFE_TOGGLES.has(args.name) || (OFF_SAFE_TOGGLES.has(args.name) && args.on === false));
  return { gate, taints };
}

// ---- who named what --------------------------------------------------------------------------------------------
// Spoken names of sites whose host does not contain them.
const ALIASES = {
  "news.ycombinator.com": ["hacker news", "hackernews", "hn"], "x.com": ["twitter", "tweet", "x"], "twitter.com": ["twitter", "x"],
  "youtube.com": ["youtube", "you tube", "yt"], "m.youtube.com": ["youtube", "you tube"], "music.youtube.com": ["youtube music"],
  "en.wikipedia.org": ["wikipedia", "wiki"], "en.m.wikipedia.org": ["wikipedia", "wiki"], "reddit.com": ["reddit"],
  "maps.google.com": ["google maps", "maps"], "mail.google.com": ["gmail", "email"], "github.com": ["github", "git hub"],
};
// Search engines, pinned to their real hosts (the Coordinator's review: google\.[a-z.]+ matched google.evil.com, so a
// "plain search" there carried text out): google.com and its country forms, and the others by name.
const SEARCH_HOSTS = /^(www\.)?(google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})|bing\.com|duckduckgo\.com|startpage\.com|ecosia\.org)$|^search\.brave\.com$/i;
const TWO_LEVEL = /^(co|com|net|org|ac|gov|edu|ne|or)\.[a-z]{2}$/;
// The registrable domain (example.co.uk, ycombinator.com) and its own label, the one before the public suffix.
export function registrable(host) {
  const l = String(host || "").toLowerCase().replace(/\.$/, "").split(".").filter(Boolean);
  if (l.length < 2) return { domain: l.join("."), label: l[0] || "" };
  const n = l.length >= 3 && TWO_LEVEL.test(l.slice(-2).join(".")) ? 3 : 2;
  return { domain: l.slice(-n).join("."), label: l[l.length - n] };
}
const words = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9.]+/g, " ").split(" ").map((w) => w.replace(/^\.+|\.+$/g, "")).filter(Boolean);
// Labels too common to count as naming a site (the owner says "news" or "online" about anything).
const STOP = new Set(["the", "and", "with", "from", "this", "that", "open", "page", "site", "website", "web", "news", "mail", "blog", "shop", "store",
  "online", "info", "help", "home", "apps", "game", "games", "video", "music", "search", "login", "account", "secure", "update", "free", "best",
  "today", "world", "first", "story", "top", "link", "click", "here", "there", "what", "show", "read", "note", "notes", "phone"]);
export function hostOf(url) { try { return new URL(/^[a-z]+:\/\//i.test(url) ? url : "https://" + url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } }
// The owner named a site when they said its host or registrable domain ("drudgereport.com"), its own label as a whole
// word ("ycombinator", at least 4 letters, not a common word) or as consecutive words run together ("drudge report"),
// or an alias ("hacker news" for news.ycombinator.com). Never a part of a word: "medieval" does not name evil.example.
export function ownerNamed(host, said) {
  host = String(host || "").toLowerCase().replace(/^www\./, "");
  if (!host) return false;
  const w = words(said);
  const { domain, label } = registrable(host);
  if (w.includes(host) || w.includes(domain)) return true;
  const joined = ` ${w.join(" ")} `;
  // an alias names its own host only (with www. or m.): "maps" names maps.google.com, not every google.com host
  const bare = host.replace(/^(www|m)\./, "");
  for (const [h, names] of Object.entries(ALIASES)) if (h.replace(/^(www|m)\./, "") === bare && names.some((n) => joined.includes(` ${n} `))) return true;
  if (label.length < 4 || STOP.has(label) || !/^[a-z0-9-]+$/.test(label)) return false;
  if (w.includes(label)) return true;
  for (let i = 0; i < w.length; i++) for (let n = 2; n <= 4 && i + n <= w.length; n++) if (w.slice(i, i + n).join("") === label) return true;
  return false;
}
// What a URL carries besides its host and path: the query's values and the fragment. On a named site, a tainted
// open_url passes only when there are none, or when every word in them is one the owner said (a search they asked for):
// docs.google.com/forms/.../formResponse?entry.1=<text> would otherwise send read text out after the owner said "google".
export function carriesOnlyOwnerWords(url, said) {
  let u; try { u = new URL(/^[a-z]+:\/\//i.test(url) ? url : "https://" + url); } catch { return false; }
  const vals = [...u.searchParams.values(), decodeURIComponent(u.hash.replace(/^#/, ""))].filter((v) => v !== "");
  if (!vals.length) return true;
  const own = new Set(words(said));
  return vals.every((v) => words(v.replace(/[+]/g, " ")).every((x) => own.has(x)));
}

// A plain search: a real search engine's /search (or DuckDuckGo's /) with a q, where the query goes to the engine.
export function plainSearch(url) {
  try { const u = new URL(url); return SEARCH_HOSTS.test(u.hostname) && /^\/(search|html\/?)?$/.test(u.pathname) && u.searchParams.has("q"); } catch { return false; }
}
export const ASKED_FOR_NOTE = /\b(notes?|write (it |that |this )?down|jot|add (it |that |this )?to (my|the) (\w+ )?list|my (\w+ )?list)\b/i;
export function affirmative(text) {
  const t = String(text || "").toLowerCase().replace(/[^a-z' ]+/g, " ").trim();
  if (!t || t.split(/\s+/).length > 6 || /\b(no|not|don't|dont|never|stop|cancel|wait)\b/.test(t)) return false;
  return /^(yes|yeah|yep|yup|sure|ok|okay|do it|go ahead|please do|please|confirm|confirmed|go for it|that's fine|fine)\b/.test(t);
}

// ---- the gate ----------------------------------------------------------------------------------------------------
// deps: confirm({reason}) -> {confirmed, reason?} (the authenticated sheet), screen() -> {source, url} (agent-use's last
// read), mediaPlaying() -> bool, now() -> ms.
export function createGate(deps = {}) {
  const now = deps.now || Date.now;
  let tainted = null, said = [], pending = null, grant = null;
  const g = {
    reset() { tainted = null; said = []; pending = null; grant = null; },
    taint(by) { if (!tainted) tainted = { by: String(by || "?"), at: now() }; },
    tainted: () => tainted,
    // the owner's own words: what they asked for, and a spoken yes to a pending question
    ownerSaid(text, { mediaPlaying = false } = {}) {
      said.push(String(text || ""));
      grant = null;            // a yes counts only for the question just asked: the owner's next words replace it
      if (pending && now() - pending.at < 60000 && !pending.sheetOnly && !mediaPlaying && affirmative(text)) { grant = { ...pending, at: now() }; }
      pending = null;
    },
    pending: () => pending,
    async check(tool, args = {}) {
      const { gate } = classify(tool, args);
      if (!gate || !tainted) return { ok: true };
      const all = said.join(" \n ");
      let site = "", ask = "";
      if (tool === "open_url") {
        site = hostOf(args.url);
        const full = String(args.url || "").includes("://") ? String(args.url) : "https://" + args.url;
        if (plainSearch(full) || (ownerNamed(site, all) && carriesOnlyOwnerWords(full, all))) return { ok: true };
        ask = `open ${site || "that page"}`;
      } else if (tool === "type_text" || (tool === "screen_act" && args.action === "type")) {
        const s = deps.screen ? deps.screen() : null;
        if (!s || s.source !== "browser") return { ok: true };       // the phone's own apps keep what is typed on the phone
        site = hostOf(s.url || "");
        if (ownerNamed(site, all)) return { ok: true };
        ask = `type "${String(args.value || "").slice(0, 40)}" into ${site || "this web page"}`;
      } else if (tool === "notes") {
        if (ASKED_FOR_NOTE.test(all)) return { ok: true };
        ask = "write that into your notes";
      } else if (tool === "set_toggle") ask = `turn ${args.name} on`;
      else if (tool === "phone_task") ask = `start a phone task: "${String(args.request || "").slice(0, 80)}"`;
      else if (tool === "undo_last_change") ask = "undo the last change";
      else ask = `use ${tool}`;
      const sheetOnly = SHEET_ONLY.has(tool) || !CLASS[tool];
      // a spoken yes from the owner's last words (asked a moment ago), for this call only
      if (grant && !sheetOnly && grant.tool === tool && grant.site === site && now() - grant.at < 60000) { grant = null; return { ok: true, by: "voice" }; }
      // the sheet: authconfirm.mjs takes an app id ([a-z0-9._-]) and a reason of at most 140 characters; 25 s keeps
      // the answer inside the MCP's 30 s tool timeout (agents.mjs voiceConfig)
      const reason = `Assistant wants to ${ask} (after reading ${tainted.by === "web" ? "the web" : "the screen"})`.slice(0, 140);
      let r = null;
      // trust "assistant": the owner's agent trust (agenttrust.mjs, board #86; off by default for the assistant) may
      // answer without the sheet
      try { r = deps.confirm ? await deps.confirm({ reason, app: "assistant", by: "assistant", timeoutMs: 25000, trust: "assistant" }) : null; } catch { r = null; }
      if (r && r.confirmed === true) return { ok: true, by: "sheet" };
      if (r && r.reason === "cancel") return { ok: false, code: "refused", question: `You said no on the screen, so I did not ${ask}.` };
      // what to tell the owner depends on why the sheet said no (issue #1416: an unanswered sheet on an unlocked phone
      // was told to unlock the phone): locked, nobody answered in time, or no secure confirm on this phone
      if (sheetOnly) {
        pending = { tool, site, at: now(), sheetOnly: true };
        const why = r?.reason;
        const question = why === "locked" ? `Unlock the phone to continue: I need you to confirm on screen before I ${ask}.`
          : why === "timeout" ? `I need you to confirm on screen before I ${ask}, and nobody confirmed. Ask me again and tap Confirm when it shows.`
          : `I need your OK on screen before I ${ask}, and the phone could not ask for it${why === "no-passcode" ? " (no passcode is set)" : ""}. Do it in the Agents app instead.`;
        return { ok: false, code: "needs_owner", question };
      }
      pending = { tool, site, at: now(), sheetOnly: false };
      return { ok: false, code: "needs_owner", question: `Should I ${ask}? Say yes to go ahead.` };
    },
  };
  return g;
}
