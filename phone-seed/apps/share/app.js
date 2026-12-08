// Share app: one visibility switch for Quick Share, LocalSend and the browser link (with its QR
// code), incoming and outgoing transfers, a file picker, and the share sheet other apps open
// with POST /api/share/sheet (bin/phone-share). All through /api/share/* (docs/SHARE.md).

const $ = (id) => document.getElementById(id);
// Every call gives up after 15 s and answers {ok:false} instead of throwing.
const post = (p, b) => {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15000);
  return fetch(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b || {}), signal: ctl.signal })
    .then((r) => r.json()).catch(() => ({ ok: false, error: "The phone did not answer" })).finally(() => clearTimeout(t));
};
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const size = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + " GB" : n >= 1e6 ? (n / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1e3)) + " kB");
const IMG = /\.(jpe?g|png|webp|gif)$/i;

let S = { visible: false, transfers: [], devices: [] };
let filesErr = "", dir = "pictures", files = [], picked = new Set(), tick = 0, recent = [], histItems = [], scanError = "", scanEnded = false;
let mins = 10;
try { mins = Number(localStorage.getItem("share.minutes")) || 10; } catch { /* no storage */ }
const when = (ms) => {
  const d = new Date(ms), n = new Date();
  if (d.toDateString() === n.toDateString()) return PK.time(d);
  return d.toLocaleDateString([], { month: "short", day: "numeric" }) + ", " + PK.time(d);
};
const extOf = (n) => ((/\.([A-Za-z0-9]{1,4})$/.exec(n) || [])[1] || "file").toUpperCase();

let qrFor = null;
function paintVis() {
  const on = S.visible && S.until > Date.now();
  $("vis").checked = !!on;
  $("me").textContent = S.name ? `This phone is "${S.name}"` : "";
  $("vissub").textContent = on
    ? `Everyone nearby, ${Math.max(1, Math.ceil((S.until - Date.now()) / 60000))} more min, then off by itself. Quick Share, LocalSend and the browser link.`
    : "Off. Nothing runs and no one nearby can see this phone.";
  for (const b of $("durs").children) b.classList.toggle("pk-on", Number(b.dataset.m) === mins);
  const url = on && S.drop && S.drop.url;
  $("qrcard").hidden = !url;
  if (url && qrFor !== url) {
    qrFor = url;
    $("url").textContent = url;
    fetch("/api/share/qr").then((r) => r.json()).then((q) => { if (q.ok && q.url === qrFor) $("qr").innerHTML = q.svg; }).catch(() => {});
  }
  if (!url) qrFor = null;
  clearTimeout(tick);
  if (on) tick = setTimeout(paintVis, 30000);
}

const LABEL = { connecting: "Connecting", ask: "Wants to share", waiting: "Waiting for the other phone to accept", receiving: "Receiving",
  sending: "Sending", done: "Done", declined: "Declined", failed: "Failed", cancelled: "Cancelled" };

function paintXfers() {
  const box = $("xfers");
  box.innerHTML = "";
  for (const t of S.transfers || []) {
    const d = document.createElement("div");
    d.className = "card";
    const what = t.text ? (t.text.kind === "url" ? "A link" : "Text") : t.files.length === 1 ? t.files[0].name : `${t.files.length} files`;
    const pct = t.total ? Math.round((t.done / t.total) * 100) : 0;
    const list = t.state === "ask" && t.files.length
      ? `<div class="flist">${t.files.slice(0, 5).map((f) => `<div class="fi"><span class="ext">${esc(extOf(f.name))}</span><span class="n">${esc(f.name)}</span><span class="sub">${size(f.size || 0)}</span></div>`).join("")}${t.files.length > 5 ? `<div class="sub">and ${t.files.length - 5} more</div>` : ""}</div>`
      : t.state === "ask" && t.text ? `<div class="flist"><div class="fi"><span class="ext">${t.text.kind === "url" ? "URL" : "TXT"}</span><span class="n">${esc(t.text.title || (t.text.kind === "url" ? "A link" : "Some text"))}</span></div></div>` : "";
    const where = t.state === "done" && t.dir === "in" && t.saved && t.saved.length ? ` · saved in ${esc([...new Set(t.saved.map((p) => p.replace(/^.*\/(Pictures|Videos|Downloads)\/.*$/, "$1")))].join(", "))}` : "";
    d.innerHTML = `<div class="row"><div class="t"><b>${esc(t.dir === "in" ? "From " + t.peer : "To " + t.peer)}</b>
      <span class="sub">${esc(what)}${t.total ? " · " + size(t.total) : ""} · ${esc(t.error || LABEL[t.state] || t.state)}${where}</span></div>
      ${t.pin ? `<span class="pin">PIN ${esc(t.pin)}</span>` : ""}</div>${list}
      ${["receiving", "sending"].includes(t.state) ? `<div class="prog"><b style="transform:scaleX(${pct / 100})"></b></div>` : ""}
      ${t.state === "ask" && t.pin ? '<span class="sub">Accept only if this PIN matches the one on the other device.</span>' : ""}
      ${t.state === "ask" ? '<div class="btns"><button class="pk-btn" data-a="no">Decline</button><button class="pk-btn pk-primary" data-a="yes">Accept</button></div>' : ""}
      ${t.state === "done" && t.dir === "in" && t.saved && t.saved.length ? '<div class="btns"><button class="pk-btn" data-a="open">Open</button></div>' : ""}
      ${["connecting", "waiting", "receiving", "sending"].includes(t.state) ? '<div class="btns"><button class="pk-btn" data-a="cancel">Cancel</button></div>' : ""}`;
    d.onclick = (e) => {
      const a = e.target.closest("button") && e.target.closest("button").dataset.a;
      if (a === "yes" || a === "no") post("/api/share/respond", { id: t.id, accept: a === "yes" });
      if (a === "cancel") post("/api/share/cancel", { id: t.id });
      if (a === "open") post("/api/share/open", { path: t.saved[0] });
    };
    box.append(d);
  }
}

function paintDevs() {
  const box = $("devs");
  box.innerHTML = "";
  box.hidden = !(S.devices || []).length;
  const rec = new Set(recent.map((r) => r.peer));
  const devs = [...(S.devices || [])].sort((x, y) => (rec.has(y.name) ? 1 : 0) - (rec.has(x.name) ? 1 : 0));
  for (const dv of devs) {
    const b = document.createElement("button");
    b.className = "pk-row dev" + (rec.has(dv.name) ? " recent" : "");
    b.innerHTML = `<span class="av">${esc((dv.name || "?").slice(0, 1).toUpperCase())}</span><span class="pk-main"><span class="pk-label" style="display:block">${esc(dv.name)}</span><span class="pk-detail" style="display:block">${["Device", "Phone", "Tablet", "Computer"][dv.type] || "Device"} · ${dv.kind === "localsend" ? "LocalSend" : "Quick Share"}</span></span>`;
    b.onclick = async () => {
      b.disabled = true; b.querySelector(".pk-detail").textContent = "Sending\u2026";
      const r = await post("/api/share/send", { device: dv.id, files: [...picked] });
      if (r.ok) { closeSheet(); picked.clear(); paintFiles(); }
      else { b.disabled = false; scanError = r.error || "Could not send"; paintDevs(); }
    };
    box.append(b);
  }
  $("scanning").hidden = !S.scanning;
  scanEnded = !S.scanning && !devs.length;
  $("rescan").hidden = S.scanning || !(scanEnded || scanError);
  $("hint").textContent = scanError ? scanError
    : S.scanning && devs.length ? `Found ${devs.length} device${devs.length > 1 ? "s" : ""}. Still looking.`
    : S.scanning ? "Android: open Quick Share, set it to Everyone and keep the screen on. iPhone or computer: open LocalSend. Same Wi-Fi network."
    : devs.length ? "Pick a device. Android needs Quick Share on Everyone with the screen on; LocalSend must be open."
    : "No devices found. Check that both are on the same Wi-Fi (guest and hotel networks often block this), then look again.";
}
async function loadHist() {
  const r = await fetch("/api/share/history").then((x) => x.json()).catch(() => null);
  if (!r || !r.ok) return;
  recent = r.recent || []; histItems = r.items || [];
  paintHist();
}
function paintHist() {
  $("histwrap").hidden = !histItems.length;
  const box = $("hist");
  box.innerHTML = "";
  for (const h of histItems.slice(0, 30)) {
    const live = h.saved.filter((f) => f.exists);
    const what = h.text ? (h.text.kind === "url" ? "A link" : "Text") : h.files.length === 1 ? h.files[0].name : `${h.files.length} files`;
    const ok = h.state === "done";
    const b = document.createElement("button");
    b.className = "pk-row hrow";
    b.innerHTML = `<span class="av">${h.dir === "in" ? "\u2193" : "\u2191"}</span><span class="pk-main"><span class="pk-label" style="display:block">${esc(h.dir === "in" ? h.peer || "Unknown device" : "To " + h.peer)}</span>
      <span class="pk-detail ${ok ? "" : "bad"}" style="display:block">${esc(what)}${h.total ? " \u00b7 " + size(h.total) : ""} \u00b7 ${esc(ok ? (h.dir === "in" ? "Received" : "Sent") : h.error || LABEL[h.state] || h.state)} \u00b7 ${esc(when(h.at))}</span></span>`;
    b.onclick = () => {
      if (h.dir === "in" && live.length) return post("/api/share/open", { path: live[0].path });
      if (h.dir === "in" && ok) { b.querySelector(".pk-detail").textContent = "That file was moved or deleted"; }
    };
    box.append(b);
  }
}
$("histclear").onclick = async () => { await post("/api/share/history/clear", {}); loadHist(); };
$("rescan").onclick = () => { scanError = ""; post("/api/share/scan", { on: true, seconds: 90 }).then((r) => { if (r && r.ok === false) { scanError = r.error || "Could not look for devices"; paintDevs(); } else apply(r); }); };
$("durs").onclick = async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  mins = Number(b.dataset.m);
  try { localStorage.setItem("share.minutes", String(mins)); } catch { /* no storage */ }
  paintVis();
  if (S.visible && S.until > Date.now()) apply(await post("/api/share/visible", { on: true, minutes: mins }));
};

function apply(s) {
  if (!s || s.visible === undefined) return;
  S = s;
  paintVis();
  paintXfers();
  if (devSheet) paintDevs();
}

async function loadFiles() {
  const r = await post("/api/share/files", { dir });
  filesErr = r && r.ok === false && !r.files ? r.error || "The phone did not answer" : "";
  files = (r && r.files) || [];
  paintFiles();
}

function paintFiles() {
  const box = $("files");
  box.innerHTML = "";
  if (!files.length) box.innerHTML = filesErr ? `<div class="pk-empty"><b>Couldn't load files</b>${esc(filesErr)}<div><button class="pk-btn pk-primary" id="fretry">Try again</button></div></div>`
    : '<div class="pk-empty"><b>No files here</b>Pick another place above.</div>';
  if (filesErr && !files.length) $("fretry").onclick = loadFiles;
  const grid = dir === "pictures";
  const wrap = document.createElement("div");
  wrap.className = grid ? "grid" : files.length ? "pk-group" : "";
  for (const f of files.slice(0, 150)) {
    const b = document.createElement("button");
    b.className = (grid ? "ph" : "pk-row fl") + (picked.has(f.path) ? " sel" : "");
    if (grid && IMG.test(f.name)) b.innerHTML = `<img loading="lazy" decoding="async" src="/api/camera/thumb?name=${encodeURIComponent(f.name)}" alt=""><span class="ck"></span>`;
    else if (grid) b.innerHTML = `<span class="nm">${esc(f.name)}</span><span class="ck"></span>`;
    else b.innerHTML = `<span class="pk-main"><span class="pk-label" style="display:block">${esc(f.name)}</span><span class="pk-detail" style="display:block">${size(f.size)}</span></span><span class="ck"></span>`;
    b.onclick = () => {
      picked.has(f.path) ? picked.delete(f.path) : picked.add(f.path);
      b.classList.toggle("sel", picked.has(f.path));
      paintSend();
    };
    wrap.append(b);
  }
  box.append(wrap);
  paintSend();
}

function paintSend() {
  const n = picked.size;
  $("send").disabled = !n;
  $("send").textContent = n ? `Send ${n} file${n > 1 ? "s" : ""}` : "Select files to send";
}

// Browser link: offer the picked files on the drop page and show its QR code.
async function viaQR() {
  const r = await post("/api/share/offer", { files: [...picked] });
  apply(r);
  closeSheet();
  picked.clear();
  paintFiles();
  $("qrcard").scrollIntoView({ block: "center" });
}

// Files handed over by another app or bin/phone-share: select them and open the device list.
let sheetAt = 0;
async function takeSheet(x) {
  const files = x && x.files;
  if (!files || !files.length) return;
  if (x.at && x.at === sheetAt) return;      // this page already took it
  sheetAt = x.at;
  picked = new Set(files);
  paintSend();
  $("send").textContent = `Send ${files.length} file${files.length > 1 ? "s" : ""}`;
  openSheet();
}

// The device list is a kit sheet; closing it (Done, swipe down, backdrop, Back) stops the scan.
let devSheet = null;
function openSheet() {
  if (devSheet) { paintDevs(); return; }
  const done = PK.el("button", { class: "pk-tb pk-on", text: "Done", onclick: () => closeSheet() });
  devSheet = PK.sheet({ title: "Send to", body: $("devsheet"), right: done, onClose: () => { devSheet = null; post("/api/share/scan", { on: false }).then(apply); } });
  scanError = "";
  loadHist();
  paintDevs();
  post("/api/share/scan", { on: true, seconds: 90 }).then((r) => { if (r && r.ok === false) { scanError = r.error || "Could not look for devices. Is Wi-Fi connected?"; paintDevs(); } else apply(r); });
}
function closeSheet() { if (devSheet) devSheet.close(); }

$("vis").onchange = async () => {
  PK.haptic("click");
  const on = !(S.visible && S.until > Date.now());
  apply({ ...S, visible: on, until: on ? Date.now() + mins * 60000 : null });
  const r = await post("/api/share/visible", { on, minutes: mins });
  if (r && r.ok === false) { apply({ ...S, visible: false, until: null }); $("vissub").textContent = r.error || "Could not turn sharing on (is Wi-Fi connected?)"; }
  else apply(r);
};
$("tabs").onclick = (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  for (const x of $("tabs").children) x.classList.toggle("pk-on", x === b);
  dir = b.dataset.d;
  loadFiles();
};
$("send").onclick = openSheet;
$("viaqr").onclick = viaQR;

const es = new EventSource("/api/events");
es.onmessage = (m) => {
  try {
    const ev = JSON.parse(m.data);
    if (ev.type === "share") apply(ev);
    if (ev.type === "share-history") loadHist();
    if (ev.type === "share-sheet") fetch("/api/share/sheet").then((r) => r.json()).then(takeSheet);
  } catch { /* other events */ }
};
fetch("/api/share/sheet").then((r) => r.json()).then(takeSheet).catch(() => {});
fetch("/api/share").then((r) => r.json()).then(apply).catch(() => {});
loadFiles();
loadHist();
window.addEventListener("pagehide", () => { if (devSheet) post("/api/share/scan", { on: false }); });
PK.collapse($("hdr"), $("main"));
