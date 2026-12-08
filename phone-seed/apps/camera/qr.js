// Live QR codes in the Camera (ui lane, board #70, issue #1006; docs/APPS.md "Camera app"). While the preview runs
// in Photo mode, a small frame (720 px on the long side, JPEG) goes to POST /api/shots/codes (zbarimg on the phone)
// every 0.7 s, one at a time. A code in view shows a chip above the shutter: a Wi-Fi code joins the network
// (/api/wifi/join), a link opens in the browser, a contact card (vCard or MECARD) goes to Contacts, anything else can be
// copied. The chip stays while the code is in view and goes 2.5 s after it leaves. Settings (the gear): "Scan QR codes"
// (on by default, kept in this page's localStorage). Nothing runs while the page is hidden, the preview is paused,
// the viewer or a timer is up, or in Video mode.
// Reads the page's state from the DOM (app.js keeps #live, #modes, #viewer, #count), so app.js only adds the setting.

(() => {
  const { el, toast, haptic, api, confirm } = window.PK;
  const $ = (id) => document.getElementById(id);
  const post = (p, body) => api(p, { body });
  const KEY = "camera.qr";
  const enabled = () => { try { return localStorage.getItem(KEY) !== "0"; } catch { return true; } };
  window.cameraQr = {
    enabled,
    set(on) { try { localStorage.setItem(KEY, on ? "1" : "0"); } catch { /* private */ } if (!on) clear(); kick(); },
  };

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: false });
  let timer = 0, inflight = false, dead = false, serverScan = true;   // serverScan: POST /api/camera/codes (an older server: the upload below)
  let shown = null, lastSeen = 0, hideT = 0, acting = false;

  const chip = el("button", { id: "qr-chip", class: "qr-chip", type: "button", hidden: true });
  const ic = el("i", { class: "qr-ic" }), label = el("span", { class: "qr-l" }), sub = el("span", { class: "qr-s" });
  chip.append(ic, el("span", { class: "qr-t" }, label, sub));
  ($("finder") || document.body).append(chip);

  function ready() {
    const live = $("live"), modes = $("modes"), viewer = $("viewer"), count = $("count"), msg = $("msg");
    if (dead || !enabled() || document.hidden) return false;
    if (!live || !live.getAttribute("src") || !live.naturalWidth) return false;
    const mode = modes && modes.querySelector(".on");
    if (mode && mode.dataset.mode !== "photo") return false;
    if (viewer && !viewer.hidden) return false;
    if (count && !count.hidden) return false;
    if (msg && !msg.hidden) return false;                       // starting, paused or an error
    return true;
  }
  function kick() { clearTimeout(timer); timer = setTimeout(tick, 120); }
  async function tick() {
    clearTimeout(timer);
    if (!ready()) { if (shown && Date.now() - lastSeen > 2500) clear(); timer = document.hidden ? 0 : setTimeout(tick, 1500); return; }
    if (inflight) { timer = setTimeout(tick, 300); return; }
    if (serverScan) {
      // the server reads its own last preview frame (one long-lived zbar helper, #137 item 11): nothing to encode or upload
      inflight = true;
      let r = null;
      try { r = await fetch("/api/camera/codes", { method: "POST" }).then((x) => x.json()); } catch { r = null; }
      inflight = false;
      // no such route (an older server answers 404, not JSON) or no helper: the page's own frame through /api/shots/codes
      if (!r || (r.ok === false && /not installed/.test(r.error || ""))) { serverScan = false; timer = setTimeout(tick, 120); return; }
      found(r);
      return;
    }
    const live = $("live"), w = live.naturalWidth, h = live.naturalHeight, k = Math.min(1, 720 / Math.max(w, h));
    canvas.width = Math.round(w * k); canvas.height = Math.round(h * k);
    let blob = null;
    try { ctx.drawImage(live, 0, 0, canvas.width, canvas.height); blob = await new Promise((ok) => canvas.toBlob(ok, "image/jpeg", 0.85)); } catch { blob = null; }
    if (!blob) { timer = setTimeout(tick, 1500); return; }
    inflight = true;
    let r = null;
    try { r = await fetch("/api/shots/codes", { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: blob }).then((x) => x.json()); } catch { r = null; }
    inflight = false;
    if (r && r.ok === false && /not installed/.test(r.error || "")) { dead = true; console.log("camera qr: " + r.error); return; }
    found(r);
  }
  function found(r) {
    if (r && r.ok && !r.busy) {
      const c = (r.codes || []).find((x) => x && typeof x.data === "string" && x.data.trim());
      if (c) see(c.data.trim());
      else if (shown && Date.now() - lastSeen > 2500) clear();
    }
    timer = setTimeout(tick, 700);
  }

  // ---- a link's address, as the owner should read it (as iOS: the whole domain, before anything opens) ----
  // Punycode (RFC 3492) labels are shown decoded; a label that mixes scripts (Latin with Cyrillic or Greek ...) or is
  // made only of letters that look Latin (Cyrillic "аррӏе") is flagged, and so is a link with a user name before its
  // host (https://bank.com@evil.example). A flagged link opens only after a confirm that shows both spellings.
  function punyDecode(s) {
    const base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700;
    let n = 128, i = 0, bias = 72;
    const d = s.lastIndexOf("-"), out = d > 0 ? [...s.slice(0, d)].map((c) => c.codePointAt(0)) : [];
    const digit = (c) => (c >= 48 && c <= 57 ? c - 22 : c >= 65 && c <= 90 ? c - 65 : c >= 97 && c <= 122 ? c - 97 : base);
    const adapt = (delta, num, first) => { delta = first ? Math.floor(delta / damp) : delta >> 1; delta += Math.floor(delta / num); let k = 0; for (; delta > ((base - tMin) * tMax) >> 1; k += base) delta = Math.floor(delta / (base - tMin)); return k + Math.floor((base - tMin + 1) * delta / (delta + skew)); };
    for (let p = d > 0 ? d + 1 : 0; p < s.length;) {
      const oldi = i;
      for (let w = 1, k = base; ; k += base) {
        if (p >= s.length) return null;
        const dg = digit(s.charCodeAt(p++));
        if (dg >= base) return null;
        i += dg * w;
        const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
        if (dg < t) break;
        w *= base - t;
        if (w > 1e12) return null;
      }
      bias = adapt(i - oldi, out.length + 1, oldi === 0);
      n += Math.floor(i / (out.length + 1)); i %= out.length + 1;
      if (n > 0x10ffff) return null;
      out.splice(i++, 0, n);
    }
    return String.fromCodePoint(...out);
  }
  const SCRIPTS = [["Latin", /\p{Script=Latin}/u], ["Cyrillic", /\p{Script=Cyrillic}/u], ["Greek", /\p{Script=Greek}/u], ["Armenian", /\p{Script=Armenian}/u], ["Cherokee", /\p{Script=Cherokee}/u]];
  const LOOKS_LATIN = /^[аеорсухіјѕԁӏһвкмнтԛԝοαρτνικυχεηςϲϳ0-9-]+$/u;       // Cyrillic and Greek letters that pass for Latin ones
  function linkInfo(href) {
    let u;
    try { u = new URL(href); } catch { return null; }
    const ascii = u.hostname, labels = ascii.split(".");
    const shown = labels.map((l) => (/^xn--/i.test(l) ? punyDecode(l.slice(4).toLowerCase()) || l : l)).join(".") + (u.port ? ":" + u.port : "");
    let why = "";
    for (const l of shown.split(".")) {
      if (/^[\x00-\x7f]*$/.test(l)) continue;
      const scripts = new Set();
      for (const ch of l) for (const [name, re] of SCRIPTS) if (re.test(ch)) scripts.add(name);
      if (scripts.size > 1) { why = "Mixes " + [...scripts].join(" and ") + " letters"; break; }
      if (LOOKS_LATIN.test(l)) { why = "Uses Cyrillic or Greek letters that look like Latin ones"; break; }
    }
    if (!why && (u.username || u.password)) why = "Has a name before the address";
    return { shown, ascii: ascii + (u.port ? ":" + u.port : ""), why };
  }

  // ---- what a code is ----
  const unesc = (s) => s.replace(/\\(.)/g, "$1");
  function field(s, k) { const m = new RegExp("(?:^[A-Z]+:|;)" + k + ":((?:\\\\.|[^;])*)", "i").exec(s); return m ? unesc(m[1]) : ""; }
  function mecardToVcf(s) {
    const n = field(s, "N"), [last, first] = n.includes(",") ? n.split(",") : [n, ""];
    const lines = ["BEGIN:VCARD", "VERSION:3.0", "N:" + (last || "").trim() + ";" + (first || "").trim() + ";;;", "FN:" + [first, last].filter(Boolean).map((x) => x.trim()).join(" ")];
    for (const m of s.matchAll(/(?:^MECARD:|;)TEL:((?:\\.|[^;])*)/gi)) lines.push("TEL;TYPE=CELL:" + unesc(m[1]));
    for (const m of s.matchAll(/(?:^MECARD:|;)EMAIL:((?:\\.|[^;])*)/gi)) lines.push("EMAIL:" + unesc(m[1]));
    for (const [k, v] of [["ORG", "ORG"], ["NOTE", "NOTE"], ["URL", "URL"], ["ADR", "ADR;TYPE=HOME"]]) { const x = field(s, k); if (x) lines.push(v + ":" + (k === "ADR" ? ";;" + x + ";;;;" : x)); }
    lines.push("END:VCARD");
    return lines.join("\r\n");
  }
  function classify(d) {
    if (/^WIFI:/i.test(d)) { const ssid = field(d, "S") || "the network"; return { kind: "wifi", glyph: "qr-wifi", label: "Join “" + ssid.slice(0, 32) + "”", sub: "Wi-Fi network", ssid }; }
    if (/^https?:\/\/\S+$/i.test(d)) {
      const li = linkInfo(d);
      if (li) return { kind: "url", glyph: "qr-link", label: "Open " + li.shown, sub: li.why ? (/name before/.test(li.why) ? "Hidden address: check before opening" : "Lookalike letters: check before opening") : "Website", warn: !!li.why, link: li };
    }
    if (/^BEGIN:VCARD/i.test(d)) { const fn = (/^FN[^:]*:(.*)$/im.exec(d) || [])[1] || (/^N[^:]*:([^;\r\n]*)/im.exec(d) || [])[1] || "a contact"; return { kind: "vcard", glyph: "qr-person", label: "Add " + fn.trim().slice(0, 32), sub: "Contact", vcf: d }; }
    if (/^MECARD:/i.test(d)) { const vcf = mecardToVcf(d), fn = (/^FN:(.*)$/m.exec(vcf) || [])[1] || "a contact"; return { kind: "vcard", glyph: "qr-person", label: "Add " + (fn.trim() || "a contact").slice(0, 32), sub: "Contact", vcf }; }
    return { kind: "text", glyph: "qr-text", label: "Copy “" + d.replace(/\s+/g, " ").slice(0, 28) + (d.length > 28 ? "…" : "") + "”", sub: "Text in the code" };
  }

  function see(data) {
    lastSeen = Date.now();
    clearTimeout(hideT); hideT = setTimeout(() => { if (Date.now() - lastSeen >= 2500) clear(); }, 2600);
    if (shown && shown.data === data) return;
    shown = { data, ...classify(data) };
    ic.style.setProperty("--m", "url(ic/" + shown.glyph + ".png)");
    label.textContent = shown.label; sub.textContent = shown.sub;
    chip.classList.toggle("warn", !!shown.warn);
    chip.setAttribute("aria-label", shown.label);
    chip.hidden = false;
    requestAnimationFrame(() => chip.classList.add("in"));
    haptic("tick");
  }
  function clear() {
    if (acting) return;
    shown = null; clearTimeout(hideT);
    chip.classList.remove("in");
    setTimeout(() => { if (!shown) chip.hidden = true; }, 200);
  }

  chip.addEventListener("click", async () => {
    if (!shown || acting) return;
    const s = shown;
    haptic("click");
    acting = true;
    try {
      if (s.kind === "wifi") {
        sub.textContent = "Joining…";
        const r = await post("/api/wifi/join", { qr: s.data }).catch((e) => ({ ok: false, error: e.message }));
        toast(r && r.ok !== false ? "Connected to " + s.ssid : (r && r.error) || "Could not join " + s.ssid);
      } else if (s.kind === "url") {
        if (s.warn && !(await confirm("Open " + s.link.shown + "?", { ok: "Open anyway", danger: true,
          detail: s.link.why + ". It may imitate another site. Its address is written " + s.link.ascii + "." }))) return;
        await post("/api/open", { url: s.data }).catch(() => toast("Could not open the link"));
      } else if (s.kind === "vcard") {
        const r = await post("/api/contacts/import", { vcf: s.vcf }).catch((e) => ({ ok: false, error: e.message }));
        toast(r && r.ok ? (r.added ? "Added to contacts" : "Already in contacts") : (r && r.error) || "Could not add the contact");
      } else {
        const r = await post("/api/shots/clip", { text: s.data }).catch(() => null);
        if (!r || r.ok === false) toast("Could not copy");     // success: the system Copied chip (#198)
      }
    } finally { acting = false; if (shown === s) sub.textContent = s.sub; }
  });

  document.addEventListener("visibilitychange", () => { if (!document.hidden) kick(); else { clearTimeout(timer); timer = 0; clear(); } });
  const live = $("live");
  if (live) live.addEventListener("load", () => { if (!timer) kick(); });
  kick();
  window.__cameraQr = { see, clear, classify, linkInfo, punyDecode, state: () => shown };      // the harness
})();
