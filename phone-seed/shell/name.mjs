// The voice assistant's name (board #122, owner 2026-11-08; #259: the app itself is always "Agents", 2026-11-20): "Agent" unless the owner renames it (the default was "Computer" until
// 2026-11-18, owner: "it's agent by default ... the user should be able ... to name their agent"). One source of truth for every
// screen and service: the overlay's pill, what the assistant says, notifications, captions, and the wake
// phrases ("Hey <name>", "OK <name>", built by assistant.mjs from wakePhrases()). Nothing else hard-codes it.
//   GET  /api/name          -> {ok, name, default, wake: ["Hey <name>", "OK <name>"]}
//   POST /api/name {name}   -> {ok, name} or {ok: false, error}; "" puts the default back, any other name is kept
//   event {type: "name", name, wake} on a change
// Saved as settings.json "agentName" (absent = the default, which then follows DEFAULT_NAME). The page side is theme/name.js (window.phoneName, the
// "phone-name" event, <html data-name>).
import { settings, saveSettings, broadcast } from "./util.mjs";

export const DEFAULT_NAME = "Agent";

// 1 to 3 words of letters (any script), each 2 to 16 long with a vowel (Latin text) so it can be said, 24 characters in
// all, no digits or symbols beyond an apostrophe or hyphen inside a word. Returns the tidy name or {error}.
export function checkName(raw) {
  if (typeof raw !== "string") return { error: "Type a name." };
  const s = raw.normalize("NFC").replace(/\s+/g, " ").trim();
  if (!s) return { name: DEFAULT_NAME };
  if (s.length > 24) return { error: "Keep it to 24 letters or fewer." };
  if (/\d/.test(s)) return { error: "Use letters only, no numbers." };
  const words = s.split(" ");
  if (words.length > 3) return { error: "Use one to three words." };
  for (const w of words) {
    if (!/^\p{L}[\p{L}'’-]*\p{L}$/u.test(w)) return { error: "Use letters only." };
    if (w.length > 16) return { error: "Each word can have at most 16 letters." };
    if (/^[\p{Script=Latin}'’-]+$/u.test(w) && !/[aeiouyàáâäãåæèéêëìíîïòóôöõøùúûüý]/i.test(w)) return { error: "\"" + w + "\" needs a vowel so it can be said." };
  }
  // each word starts with a capital, as a name does; the rest as typed
  return { name: words.map((w) => w[0].toLocaleUpperCase() + w.slice(1)).join(" ") };
}

export function agentName() {
  const n = typeof settings.agentName === "string" ? checkName(settings.agentName) : null;
  return n && n.name ? n.name : DEFAULT_NAME;
}
export const wakePhrases = (name = agentName()) => ["Hey " + name, "OK " + name];

export async function handle(p, method, b) {
  if (p !== "/api/name") return undefined;
  if (method === "GET") return { ok: true, name: agentName(), default: DEFAULT_NAME, custom: typeof settings.agentName === "string", wake: wakePhrases() };
  if (method !== "POST") return undefined;
  const r = checkName(b && b.name);
  if (r.error) return { ok: false, error: r.error };
  // "" puts the default back (and follows it if the default changes); any name typed, the default's own included, is
  // kept as typed, so a later change of the default (Computer -> Agent, 2026-11-18) never renames a phone
  const reset = !String((b && b.name) || "").trim();
  const same = r.name === agentName();
  if (reset) delete settings.agentName; else settings.agentName = r.name;
  saveSettings();
  if (same) return { ok: true, name: r.name, wake: wakePhrases(r.name) };
  broadcast({ type: "name", name: r.name, wake: wakePhrases(r.name) });
  return { ok: true, name: r.name, wake: wakePhrases(r.name) };
}
