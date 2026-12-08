// Agent trust (board #86, 2026-12-07): how often "Confirm it's you" interrupts the owner while an agent works.
// Threat model and rules: docs/SECURITY.md "Confirm it's you", decision 8 (T1 to T8).
//
// The owner picks one of three modes in Settings > Privacy > "While an agent works":
//   "unlocked" (default): no sheet for an agent's step while the phone is unlocked and an agent run the owner started
//                         is going (a chat turn, an Ask task or a voice session);
//   "grace":              the sheet once, then no sheet for 15 minutes or until the phone locks, whichever is first;
//   "ask":                the sheet every time (the behaviour before #86).
// and which kinds of step that covers (`cats`): taps and keys in apps (agentuse.mjs, app "agent"), texts the agent sends
// (messages.mjs, app "messages"), the voice assistant's steps after it read the web (voicegate.mjs, app "assistant").
//
// What this can never cover, whatever the setting says (checked here and again in authconfirm.mjs):
//   - a request without an in-process `trust` category: the HTTP route /api/auth/confirm never passes one, so no
//     process can trust itself, and passwords, passkeys, app lock, security settings, mods, mod adopt and automations
//     (none of which pass one) always show the sheet;
//   - `require: "passcode"` and tap requests (`allowTap`);
//   - a locked phone, a phone with no passcode, or no agent run going;
//   - payments and purchases (agentuse.mjs passes no category for a MONEY label).
// A trusted step still gets a single-use token (method "trust", authconfirm.mjs), is still logged, and counts toward
// its own cap (TRUST_PER_MINUTE); over the cap the sheet comes back.
//
// Settings: settings.agentTrust = {mode, cats: {apps, messages, assistant}}; missing = the defaults below. Only the
// owner makes it looser: POST /api/privacy/agent-trust (server.mjs) wants a "Confirm it's you" token (fingerprint or
// passcode) or the passcode when the new value trusts more than the old one. Making it stricter needs nothing.

export const GRACE_MS = 15 * 60 * 1000;
export const TRUST_PER_MINUTE = 30;
export const MODES = ["unlocked", "grace", "ask"];
export const DEFAULTS = Object.freeze({ mode: "unlocked", cats: Object.freeze({ apps: true, messages: true, assistant: false }) });
// category -> the only app id that may claim it, and who must be asking
const CATS = { apps: { app: "agent", by: ["agent"] }, messages: { app: "messages", by: ["agent"] }, assistant: { app: "assistant", by: ["assistant"] } };
// Never trusted, even if one day a caller passes a category by mistake.
const NEVER_APPS = new Set(["passwords", "browser", "mods", "automations", "applock", "security"]);
// Money: always the sheet (agentuse.mjs checks the tapped label with it before it offers a category).
export const MONEY = /\b(pay|payment|purchase|buy|checkout|check out|place order|order now|complete order|subscribe|donate|transfer|send money|sell|tip)\b/i;
export const REASON = "Change agent trust";        // the reason the Settings page confirms a looser setting with

let deps = { settings: () => ({}), agentWorking: () => false, now: () => Date.now() };
let grace = null;                    // {until} after an owner's yes in "grace" mode; null after any lock
const hits = new Map();              // app -> [ms] trusted answers in the last minute

export function init(d) { deps = { ...deps, ...d }; }

// The owner's setting, with defaults for anything missing or malformed.
export function policy(s = deps.settings()) {
  const t = s && typeof s.agentTrust === "object" && s.agentTrust ? s.agentTrust : {};
  const mode = MODES.includes(t.mode) ? t.mode : DEFAULTS.mode;
  const c = t.cats && typeof t.cats === "object" ? t.cats : {};
  const cats = {};
  for (const k of Object.keys(DEFAULTS.cats)) cats[k] = typeof c[k] === "boolean" ? c[k] : DEFAULTS.cats[k];
  return { mode, cats };
}
// A request body merged onto the current policy: only known keys and values.
export function normalize(b = {}, cur = policy()) {
  const mode = MODES.includes(b.mode) ? b.mode : cur.mode;
  const cats = { ...cur.cats };
  if (b.cats && typeof b.cats === "object") for (const k of Object.keys(cats)) if (typeof b.cats[k] === "boolean") cats[k] = b.cats[k];
  return { mode, cats };
}
const RANK = { ask: 0, grace: 1, unlocked: 2 };
// true when `next` skips the sheet anywhere `cur` would have shown it: that change needs the owner.
export function looser(cur, next) {
  if (RANK[next.mode] > RANK[cur.mode]) return true;
  if (next.mode === "ask") return false;
  return Object.keys(next.cats).some((k) => next.cats[k] && !cur.cats[k]);
}

// The owner rule for POST /api/privacy/agent-trust: a looser change with a passcode set needs `proof`: the method a
// "Confirm it's you" token for REASON was answered with (only "fingerprint" or "passcode"; a "trust" or "tap" answer
// never counts, so an agent's own trusted step can't approve it), or "pin" after the server checked the passcode.
export function changeAllowed({ cur, next, pinSet, proof }) {
  if (!looser(cur, next) || pinSet !== true) return true;
  return proof === "fingerprint" || proof === "passcode" || proof === "pin";
}

function catOf({ app, by, trust, require, allowTap }) {
  if (typeof trust !== "string" || !Object.hasOwn(CATS, trust)) return null;
  const c = CATS[trust];
  if (app !== c.app || NEVER_APPS.has(app) || !c.by.includes(by)) return null;
  if (require !== undefined || allowTap !== undefined) return null;
  return trust;
}

// authconfirm.mjs asks this after its own checks (unlocked, passcode set) and before the sheet:
// "unlocked" | "grace" when the step may go ahead without the sheet, else null.
export function check(q = {}) {
  const cat = catOf(q);
  if (!cat) return null;
  const p = policy();
  if (p.mode === "ask" || !p.cats[cat]) return null;
  let working = false;
  try { working = deps.agentWorking() === true; } catch { working = false; }
  if (!working) return null;
  const t = deps.now();
  let how = null;
  if (p.mode === "unlocked") how = "unlocked";
  else if (grace && grace.until > t) how = "grace";
  if (!how) return null;
  const list = (hits.get(q.app) || []).filter((s) => t - s < 60000);
  hits.set(q.app, list);
  if (list.length >= TRUST_PER_MINUTE) return null;      // a runaway loop: back to the sheet (and its C6 limits)
  list.push(t);
  return how;
}

// authconfirm.mjs calls this after the owner's real yes on the sheet: in "grace" mode a yes for a covered step opens
// the window. Only fingerprint or passcode count (a tap request is never a covered step anyway).
export function granted(q = {}, method) {
  if (method !== "fingerprint" && method !== "passcode") return false;
  const cat = catOf(q);
  if (!cat) return false;
  const p = policy();
  if (p.mode !== "grace" || !p.cats[cat]) return false;
  grace = { until: deps.now() + GRACE_MS };
  return true;
}

// Any lock ends the window (server.mjs setLocked), and so does a stricter setting.
export function onLock() { grace = null; }
export function endGrace() { grace = null; }

export function state() {
  const p = policy(), t = deps.now();
  return { ...p, graceLeftMs: p.mode === "grace" && grace && grace.until > t ? grace.until - t : 0, graceMs: GRACE_MS };
}

// for tests
export function _reset() { grace = null; hits.clear(); deps = { settings: () => ({}), agentWorking: () => false, now: () => Date.now() }; }
