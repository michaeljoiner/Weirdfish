// The agents' passwordless root (board task #242, docs/SECURITY.md T7). A release image ships without the sudoers
// rule that lets the coding agents use phone-sudo, phone-snap without a password; the owner
// turns it on with Agents, in the first-boot setup or in Settings > Agents, after a plain warning. The root helper
// phone-setup (setup.mjs) installs and removes the rule and checks the owner's PIN or password; nothing here runs
// sudo. A development image always has the rule ("fixed"). The phone's own features do not need it: they use the
// narrow phone-core rule (CORE below), which is on every image.
//
//   GET  /api/agents/root                              {ok, enabled, fixed, needsAuth: null|"pin"|"password", setup}
//   POST /api/agents/root {enabled, pin?, password?}   {ok, enabled}; errors carry code: need-pin, need-password,
//                                                      wrong, wait (with retryMs), dev, down, system

import * as setup from "./setup.mjs";

// The phone's own root actions: sudo -n CORE <action> (rootfs overlay usr/local/sbin/phone-core, sudoers 15-phone-system).
// SUDO is the real sudo by path: plain "sudo" on the server's PATH is the agents' shim, which goes to phone-sudo.
export const SUDO = "/usr/bin/sudo";
export const CORE = "/usr/local/sbin/phone-core";
export const core = (...args) => ["-n", CORE, ...args];

let cache = null, at = 0;

// What the helper says. A helper that is down or older than #242 (no agentsRoot field) is a development phone or a
// phone before the change: the rule is there and cannot be switched.
export function shape(st, pending) {
  if (!st || !st.ok || typeof st.agentsRoot !== "boolean") return { ok: true, enabled: true, fixed: true, needsAuth: null, setup: !!pending };
  return { ok: true, enabled: st.agentsRoot, fixed: !!st.agentsRootFixed, needsAuth: st.agentsRootFixed ? null : st.agentsRootAuth || null, setup: !!pending };
}

export async function state(fresh = false) {
  if (!fresh && cache && Date.now() - at < 5000) return cache;
  cache = shape(await setup.status(), setup.pending());
  at = Date.now();
  return cache;
}

// May an agent turn start? On a release image only once the owner has turned Agents on: without the rule a turn has
// no undo snapshot (phone-snap) and every sudo the agent tries fails. No await on purpose (startTurn must not yield
// before it takes the turn slot): the last known answer, refreshed behind it; unknown counts as yes.
export function allowed() {
  if (!cache || Date.now() - at >= 5000) state(true).catch(() => {});
  return cache ? cache.enabled : true;
}
state(true).catch(() => {});
export const OFF_TEXT = "Agents are off on this phone. Turn them on in Settings > Agents.";

export async function set(enabled, { pin, password } = {}) {
  if (typeof enabled !== "boolean") return { ok: false, code: "format", error: "enabled must be true or false" };
  const r = await setup.agentsRoot(enabled, { pin, password });
  cache = null;
  if (!r.ok) return { ok: false, code: r.code, error: r.error, retryMs: r.retryMs };
  return { ok: true, enabled: !!r.enabled };
}

export const httpFor = (r) => r.code === "dev" ? 409 : setup.httpFor(r);
