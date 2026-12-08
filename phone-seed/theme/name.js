// The agent's name on a page (board #122): "Agent" unless the owner renamed it (shell/name.mjs, GET /api/name).
// One place for every screen: window.phoneName, <html data-name="...">, and a "phone-name" event on window when it
// changes (the home page passes the server's "name" event to setPhoneName). Text that shows the name reads
// phoneName() or listens for the event; CSS can use attr(data-name) on <html>. Nothing hard-codes the name.
const DEFAULT = "Agent";
export function phoneName() { return window.phoneName || DEFAULT; }
export function setPhoneName(name) {
  const n = typeof name === "string" && name.trim() ? name.trim() : DEFAULT;
  if (window.phoneName === n) return;
  window.phoneName = n;
  document.documentElement.dataset.name = n;
  window.dispatchEvent(new CustomEvent("phone-name", { detail: { name: n } }));
}
// fill on load; the API needs the token cookie (the shell's pages and apps on its origin have it)
export const nameReady = fetch("/api/name", { cache: "no-store" }).then((r) => r.json()).then((j) => { if (j && j.ok) setPhoneName(j.name); })
  .catch(() => { if (!window.phoneName) setPhoneName(DEFAULT); });
