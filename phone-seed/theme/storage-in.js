// storage-in.js: the one-time copy of an app's saved values to its own origin (#135, passcode lane, 2026-11-09).
// Until app origins, every in-page app kept its localStorage on the shell's origin (Weather's places page, Clock's
// stopwatch, Notes' old note, the remembered tabs). The first time the shell opens an app on http://<id>.localhost:7778
// it loads this page there instead (shell/ui/app.js openApp): the page asks the shell for the app's keys
// ({phone:"storage-ready"}), the shell answers with the ones it keeps under that app's prefixes ({phone:"storage",
// items}), the page writes them, says so ({phone:"storage-done"}) and opens the app with the same link. The app's own
// code never runs before its values are in place. Once only: a marker here keeps a later copy from overwriting what
// the app saved since. No answer in 3 s: the app opens as it is and the shell offers the copy again next time.
(() => {
  const host = location.hostname;
  const id = /^([a-z0-9-]+)\.localhost$/.exec(host);
  const go = () => location.replace(id ? "/apps/" + id[1] + "/index.html" + location.hash : "about:blank");
  const anc = location.ancestorOrigins && location.ancestorOrigins.length ? location.ancestorOrigins[0] : "";
  if (!id || window.parent === window || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(anc)) return go();
  const MARK = "__phone.copied";
  const tell = (m) => { try { window.parent.postMessage(m, anc); } catch (e) { /* the shell moved on */ } };
  let copied = null;
  try { copied = localStorage.getItem(MARK); } catch (e) { copied = "no storage"; }
  if (copied) { tell({ phone: "storage-done", wrote: 0, already: true }); return go(); }
  const t = setTimeout(go, 3000);
  addEventListener("message", (e) => {
    if (e.origin !== anc || e.source !== window.parent) return;
    const m = e.data || {};
    if (m.phone !== "storage" || !m.items || typeof m.items !== "object") return;
    clearTimeout(t);
    let wrote = 0, size = 0;
    try {
      for (const [k, v] of Object.entries(m.items).slice(0, 300)) {
        if (typeof k !== "string" || typeof v !== "string" || k === MARK || k.length > 200) continue;
        if ((size += k.length + v.length) > 2e6) break;
        localStorage.setItem(k, v); wrote++;
      }
      localStorage.setItem(MARK, String(Date.now()));
    } catch (err) { /* full or off: the app opens with what got in */ }
    tell({ phone: "storage-done", wrote });
    go();
  });
  tell({ phone: "storage-ready" });
})();
