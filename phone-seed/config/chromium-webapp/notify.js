// Notification permission on the phone's own sheet (owner 2026-11-25; shell/webnotify.mjs, docs/BROWSER.md "Web apps").
// Runs in the page's own world, top frame, from the start of every page. A page that asks for notification permission
// (Notification.requestPermission, or a push subscription while the permission is still open) gets the phone's
// "Allow <site> to send notifications?" sheet instead of Chromium's Block / Allow bar: the question goes through cs.js
// and the worker (bg.js notifyAsk) to the phone, the worker sets Chromium's own setting for this site to the answer,
// and then Chromium's requestPermission answers at once without a prompt of its own. An answer already given is
// used as it is; no answer within the sheet's time leaves the permission open ("default") and the site may ask again.
(() => {
  if (!("Notification" in window) || typeof Notification.requestPermission !== "function") return;
  const native = Notification.requestPermission.bind(Notification);
  const waiting = new Map();
  let seq = 0, open = null;
  addEventListener("message", (e) => {
    const d = e.data;
    if (e.source !== window || !d || d.__phoneNotify !== "res" || !waiting.has(d.id)) return;
    const done = waiting.get(d.id);
    waiting.delete(d.id);
    done(d.state);
  });
  // -> "granted" | "denied" | "default", once the phone has answered and Chromium's setting follows it
  const ask = () => open || (open = new Promise((res) => {
    const id = "pn" + (++seq) + Math.random().toString(36).slice(2, 8);
    waiting.set(id, res);
    postMessage({ __phoneNotify: "req", id }, location.origin === "null" ? "*" : location.origin);
    setTimeout(() => { if (waiting.delete(id)) res("default"); }, 50000);
  }).finally(() => { open = null; }));
  Notification.requestPermission = function requestPermission(callback) {
    const p = Notification.permission !== "default" ? native()
      : ask().then((state) => (state === "granted" || state === "denied" ? native().catch(() => state) : "default"));
    if (typeof callback === "function") p.then(callback, () => {});
    return p;
  };
  // Badging API: Chromium on Linux takes navigator.setAppBadge() and shows nothing. The count also goes to the phone,
  // which draws it on the web app's Home icon (shell/badges.mjs); clearAppBadge() and 0 take it away.
  const tell = (n) => { try { postMessage({ __phoneBadge: n, id: "badge" }, location.origin === "null" ? "*" : location.origin); } catch (e) { /* a sandboxed page */ } };
  const proto = window.Navigator && Navigator.prototype;
  if (proto && typeof proto.setAppBadge === "function") {
    const set = proto.setAppBadge, clear = proto.clearAppBadge;
    proto.setAppBadge = function (n) { tell(n === undefined ? 1 : Math.max(0, Math.floor(Number(n)) || 0)); return set.apply(this, arguments); };
    if (typeof clear === "function") proto.clearAppBadge = function () { tell(0); return clear.apply(this, arguments); };
  }
  if (window.PushManager && PushManager.prototype.subscribe) {
    const subscribe = PushManager.prototype.subscribe;
    PushManager.prototype.subscribe = function (...args) {
      if (Notification.permission !== "default") return subscribe.apply(this, args);
      return ask().then((state) => {
        if (state === "granted" || state === "denied") return subscribe.apply(this, args);
        throw new DOMException("Registration failed - permission denied", "NotAllowedError");
      });
    };
  }
})();
