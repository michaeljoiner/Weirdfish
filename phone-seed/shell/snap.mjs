// Undo hooks around agent turns. phone-snap is a root helper that may not exist yet,
// so every call is best-effort and failures are logged once.

import { run, broadcast, PHONE_DIR } from "./util.mjs";
import { allowed } from "./agentsroot.mjs";
import * as journal from "./settingsjournal.mjs";
import * as appsJournal from "./appsjournal.mjs";

const SNAP = "/usr/local/bin/phone-snap";
async function snap(args, timeout) {
  // Agents off on a release image (#242): no rule for phone-snap, and nothing to say about it.
  if (!allowed()) return { ok: false, code: 1, out: "", err: "agents are off" };
  const r = await run("sudo", ["-n", SNAP, ...args], { timeout });
  if (!r.ok) console.error(`phone-snap ${args.slice(0, 2).join(" ")} failed: ${r.err.trim().split("\n").pop()?.slice(0, 200) || "exit " + r.code}`);
  return r;
}
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

// The turn's History line (Settings > History, /api/changes; phone-snap keeps up to 200 characters). A voice task
// ('[Voice assistant task] The owner asked by voice for this change on the phone: "..."', assistant-intents.mjs) keeps
// its tag and the owner's words, which the wrapper used to push past the old 80-character cut (#1437).
export function snapLabel(prompt) {
  const one = String(prompt ?? "").replace(/\s+/g, " ").trim();
  const v = /^\[(Voice assistant(?: task)?)\][^"]*"([^"]*)("?)/.exec(one);
  if (v && v[2].trim()) {
    const w = v[2].trim();
    return `[${v[1]}] "${w.length > 150 ? w.slice(0, 149).trimEnd() + "…" : w + (v[3] ? '"' : "")}`.replace(/"…$/, "…");
  }
  return one.slice(0, 80);
}

// Returns true when the pre-turn snapshot was taken.
export async function pre(turnId, prompt) {
  // the owner's and agent-made apps, which the snapshots leave out (board #75): hashed and copied aside first, in step,
  // before the agent can write
  appsJournal.pre(turnId);
  const label = snapLabel(prompt);
  return (await snap(["pre", turnId, label], 60000)).ok;
}

// Returns {changes: n} or null.
export async function post(turnId) {
  const r = await snap(["post", turnId], 60000);
  const apps = appsJournal.post(turnId);   // apps the turn made or changed (board #75)
  if (!r.ok) return null;
  let j = parse(r.out);
  if (!j || typeof j !== "object") j = { changes: 0 };
  // phone-snap lists {config, status, path}; the UI wants plain paths.
  if (Array.isArray(j.paths)) j.paths = j.paths.map((x) => (typeof x === "string" ? x : x.path));
  if (apps.length) j.apps = apps;
  return j;
}

// Each turn also lists the settings it changed through the API ("settings": ["appearance.accent"], board #61).
export async function list() {
  const r = await snap(["list"], 20000);
  const out = r.ok ? parse(r.out) ?? [] : [];
  for (const t of Array.isArray(out?.turns) ? out.turns : []) {
    const s = t && !t.undone ? journal.names(t.id) : [];
    if (s.length) t.settings = s;
    const a = t && !t.undone ? appsJournal.names(t.id) : [];   // apps it made or changed (board #75)
    if (a.length) t.apps = a;
  }
  return out;
}

// Called after every successful undo (the voice assistant forgets its conversation: what it learned about the
// phone may be untrue now).
const undoHooks = new Set();
export const onUndo = (fn) => { undoHooks.add(fn); };

export async function undo(turn, force) {
  const r = await snap(["undo", turn, ...(force ? ["--force"] : [])], 120000);
  const j = parse(r.out);
  // phone-snap's JSON is the answer ({ok, reverted, backup} or {ok:false,
  // error, conflicts}); fall back to stderr when it printed nothing usable.
  const out = j && typeof j === "object" ? j : { ok: r.ok };
  if (!r.ok) { out.ok = false; out.error ||= r.err.slice(0, 300) || "undo failed"; }
  if (out.ok) {
    // the settings it changed through the API (settings.json is outside the snapshots, board #61)
    const s = await journal.undo(turn);
    if (s.restored.length || s.kept.length) out.settings = s;
    // the apps it made (removed) or changed (put back): USER_APPS_DIR is outside the snapshots too (board #75)
    const a = await appsJournal.undo(turn);
    if (a.removed.length || a.restored.length || a.kept.length) out.apps = a;
    out.commit = await commitUndo(turn);
    for (const fn of undoHooks) { try { fn(turn); } catch (e) { console.error(`undo hook: ${e.message}`); } }
  }
  broadcast({ type: "undone", turn, ok: out.ok });
  return out;
}

// The snapshots leave ~/phone/.git alone (snapper filter, issue #555): the undo put the turn's files back,
// and git records that as a new commit, so history only moves forward and later commits stay.
async function commitUndo(turn) {
  const st = await run("git", ["-C", PHONE_DIR, "status", "--porcelain"], { timeout: 20000 });
  if (!st.ok || !st.out.trim()) return null;
  await run("git", ["-C", PHONE_DIR, "add", "-A"], { timeout: 30000 });
  const c = await run("git", ["-C", PHONE_DIR, "commit", "-q", "-m", `Undo agent turn ${turn}`], { timeout: 30000 });
  if (!c.ok) { console.error(`undo commit: ${c.err.slice(0, 200)}`); return null; }
  const h = await run("git", ["-C", PHONE_DIR, "rev-parse", "--short", "HEAD"], { timeout: 5000 });
  return h.ok ? h.out.trim() : null;
}

export async function handle(p, method, body) {
  if (p === "/api/changes") return list();
  if (p === "/api/undo" && method === "POST") {
    if (!body.turn || !/^[\w.-]+$/.test(String(body.turn))) return { ok: false, error: "bad turn id" };
    return undo(String(body.turn), body.force === true);
  }
  return undefined;
}
