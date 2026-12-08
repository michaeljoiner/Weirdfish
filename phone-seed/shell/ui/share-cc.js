// Control center tile "Share" (share/daemon.mjs through shell/share.mjs). Tap: visible for 10
// minutes (like Android's "Everyone for 10 minutes") to Quick Share, LocalSend and browsers (QR
// link); tap again: hidden. Long press: the Share app (QR code, send files, transfers). Follows the `share` event; the
// minute countdown runs only while visible. The state lives here, not in the control center
// state (refreshCC replaces that with /api/controls). See docs/SHARE.md.

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="12" r="2.4"/><circle cx="18" cy="6" r="2.4"/><circle cx="18" cy="18" r="2.4"/><path d="M8.2 10.9l7.6-3.8M8.2 13.1l7.6 3.8"/></svg>';

function post(path, body) {
  return fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
    .then((r) => r.json()).catch(() => ({ ok: false }));
}

function install(cc) {
  let tick = 0, st = {};
  const vis = () => !!(st.visible && st.until > Date.now());
  const apply = (s) => {
    st = s || {};
    cc.set({});
    clearTimeout(tick);
    if (s && s.visible && s.until) tick = setTimeout(() => apply(s), Math.min(60000, Math.max(1000, s.until - Date.now())));
  };
  cc.addTile("share", {
    icon: ICON, label: "Share",
    on: vis,
    sub: () => {
      if (!vis()) return "Off";
      const m = Math.max(1, Math.ceil((st.until - Date.now()) / 60000));
      return `On, ${m} min`;
    },
    tap: () => {
      cc.hap("click");
      const on = !vis();
      apply({ ...st, visible: on, until: on ? Date.now() + 600000 : null });
      post("/api/share/visible", { on, minutes: 10 }).then((s) => { if (s && s.visible !== undefined) apply(s); });
    },
    long: () => { cc.closeTray(); post("/api/navigate", { view: "app", app: "share" }); },
  });
  cc.onEvent((ev) => { if (ev.type === "share") apply(ev); });
  fetch("/api/share").then((r) => r.json()).then(apply).catch(() => {});
}

if (window.phoneCC) install(window.phoneCC);
else window.addEventListener("phonecc", () => install(window.phoneCC), { once: true });
