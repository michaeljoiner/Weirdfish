// Settings > Bluetooth (server: shell/bluetooth.mjs, routes in docs/API.md; board #304), laid out as on iOS and Android:
// the switch, My devices (paired: icon, name, state and battery; a tap connects or disconnects, the (i) button opens
// the device's page: name, type, connect automatically, details, Forget), Other devices (a live scan; a tap pairs;
// devices whose name has not arrived are grouped last), and connected game controllers with their rumble test
// (docs/STEAM.md "Controllers"). Pairing shows its step on the row; when the device needs the owner, a sheet (the home
// page's #confirm sheet) shows the number to compare, the code to type on a keyboard, or a field for a PIN. A failure
// says why in plain words, on a sheet and on the row.
// Called once by settings.js with its builders; returns the page loader. While the page is open the list is read every
// 2 s during a scan, 3 s otherwise and 0.7 s during a pairing; scans run in rounds (SCAN_ROUNDS of SCAN_S, then the
// Scan button) and stop when the page closes. Nothing polls while the page is closed.
// Rows are kept by MAC and changed in place (#131: the page was rebuilt every 2 s, so buttons were replaced under the
// finger): a row is redrawn only when what it shows changed, new devices go at the end, and nothing changes while a
// finger is on the page (the read after it lifts catches up).

import { choiceSheet } from "./choice.js";

const KIND = { xbox: "Xbox", playstation: "PlayStation", nintendo: "Nintendo", steam: "Steam", gamesir: "GameSir", "8bitdo": "8BitDo", generic: "Controller" };
const TYPES = [["headphones", "Headphones"], ["speaker", "Speaker"], ["car", "Car"], ["controller", "Game controller"], ["keyboard", "Keyboard"],
  ["mouse", "Mouse"], ["phone", "Phone"], ["computer", "Computer"], ["watch", "Watch"], ["other", "Other"]];
const TYPE_NAME = Object.fromEntries(TYPES);
// Row glyphs (24 px, stroked like the Settings root rows): UI glyphs, not app icons.
const GLYPH = {
  headphones: '<path d="M4.5 14v-2a7.5 7.5 0 0 1 15 0v2"/><rect x="3.5" y="13.5" width="4" height="6.5" rx="1.8"/><rect x="16.5" y="13.5" width="4" height="6.5" rx="1.8"/>',
  speaker: '<rect x="6.5" y="3" width="11" height="18" rx="2.5"/><circle cx="12" cy="14.5" r="3"/><circle cx="12" cy="7.5" r="1" fill="currentColor"/>',
  car: '<path d="M4 16.5v-3.2l1.9-5a2 2 0 0 1 1.9-1.3h8.4a2 2 0 0 1 1.9 1.3l1.9 5v3.2M4 13.5h16M6 16.5v2M18 16.5v2M3.5 16.5h17"/>',
  controller: '<path d="M7.5 7.5h9a4.5 4.5 0 0 1 4.4 3.6l.8 4.2a2.4 2.4 0 0 1-4.3 1.9L16 15.5H8l-1.4 1.7a2.4 2.4 0 0 1-4.3-1.9l.8-4.2a4.5 4.5 0 0 1 4.4-3.6z"/><path d="M8.5 10v3M7 11.5h3"/><circle cx="15.5" cy="11.5" r="0.9" fill="currentColor"/>',
  keyboard: '<rect x="2.5" y="6.5" width="19" height="11" rx="2.5"/><path d="M6 10h.5M9.5 10h.5M13 10h.5M16.5 10h.5M6.5 14h11"/>',
  mouse: '<rect x="7" y="3" width="10" height="18" rx="5"/><path d="M12 6.5v3.5"/>',
  phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
  computer: '<rect x="4" y="5" width="16" height="11" rx="2"/><path d="M2.5 19.5h19"/>',
  watch: '<rect x="7" y="7" width="10" height="10" rx="3"/><path d="M9 7l.7-3.5h4.6L15 7M9 17l.7 3.5h4.6L15 17"/>',
  other: '<path d="M7 7.5l10 9-5 4.5V3l5 4.5-10 9"/>',
};
const INFO = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5"/><circle cx="12" cy="7.8" r="0.9" fill="currentColor" stroke="none"/></svg>';
const PLUS = '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>';
const SCAN_S = 30;
const SCAN_ROUNDS = 4;   // two minutes of scanning per visit at most
const PROFILE = { audio: "Music and video sound", calls: "Calls and microphone", input: "Typing, pointing or game input" };

export function bluetoothPage(h) {
  const { group, cards, row, btn, armedBtn, el, api, toast, haptic, pages, toggle, stack, makePage, push, pop } = h;
  const post = (path, body) => api(path, body || {});
  const isOpen = () => stack.includes("bluetooth");
  const isPairOpen = () => stack.includes("btpair");
  let scanEnd = 0, timer = 0, rounds = 0, scanned = false, last = null;
  const busy = new Map();        // MAC -> what the row says meanwhile ("Connecting…")
  const errors = new Map();      // MAC -> why the last try failed, until the next try
  let padBattery = {};           // MAC -> the kernel's battery percent of a connected pad
  let showUnnamed = false;

  const wrap = () => document.getElementById("confirm"), sheetEl = () => document.getElementById("confirm-sheet");
  let sheetSig = "";
  const openSheet = (cls) => { const s = sheetEl(); s.textContent = ""; s.className = cls || ""; wrap().hidden = false; return s; };
  const closeSheet = () => { if (sheetEl().className.startsWith("bt-")) { wrap().hidden = true; sheetEl().className = ""; } sheetSig = ""; };
  const bigBtn = (label, cls, fn) => { const b = el("button", "st-btn big " + cls, label); b.type = "button"; b.onclick = () => { haptic("tap"); fn(); }; return b; };

  const glyph = (dev) => {
    const s = el("span", "st-ric bt-ic" + (dev.connected ? " on" : ""));
    s.style.setProperty("--c", dev.connected ? "#0A84FF" : "#8E8E93");
    s.innerHTML = '<svg viewBox="0 0 24 24">' + (GLYPH[dev.type] || GLYPH[dev.kind === "audio" ? "headphones" : dev.kind] || GLYPH.other) + "</svg>";
    return s;
  };
  const battery = (dev) => (dev.battery != null ? dev.battery : padBattery[dev.mac]);
  function statusText(dev) {
    if (busy.has(dev.mac)) return busy.get(dev.mac);
    if (errors.has(dev.mac)) return errors.get(dev.mac);
    const bits = [];
    if (dev.unnamed && !dev.paired) bits.push("No name yet");
    if (dev.paired) bits.push(dev.connected ? "Connected" : "Not connected");
    else if (dev.type && dev.type !== "other" && !dev.unnamed) bits.push(TYPE_NAME[dev.type] || dev.type);
    const bat = battery(dev);
    if (dev.connected && bat != null) bits.push("Battery " + bat + "%");
    return bits.join(" · ");
  }
  function devRow(dev, right, onTap) {
    const r = el("div", "st-row bt-dev" + (errors.has(dev.mac) && !busy.has(dev.mac) ? " bt-failed" : ""));
    const g = el("div", "grow");
    g.append(el("span", "", dev.name || dev.mac));
    const st = statusText(dev);
    if (st) g.append(el("span", "dim", st));
    r.append(glyph(dev), g);
    if (right) r.append(right);
    r.addEventListener("click", (e) => { if (e.target.closest("button") || busy.has(dev.mac)) return; haptic("tap"); onTap(); });
    return r;
  }
  const devSig = (dev) => JSON.stringify([dev.name, dev.type, dev.unnamed, dev.paired, dev.connected, battery(dev), busy.get(dev.mac), errors.get(dev.mac)]);

  // ---- actions ----
  async function act(dev, path, saying, okText) {
    if (busy.has(dev.mac)) return null;
    busy.set(dev.mac, saying);
    errors.delete(dev.mac);
    load();
    let r;
    try { r = await post(path, { mac: dev.mac }); } catch (e) { r = null; }
    busy.delete(dev.mac);
    if (!r || r.ok === false) {
      const why = (r && r.error) || "Bluetooth isn't answering. Try again.";
      haptic("error");
      errors.set(dev.mac, why);
      toast(why);
    } else if (r.note) toast(r.note);
    else if (okText) toast(okText);
    schedule(300);
    return r;
  }
  const connect = (dev) => (dev.paired ? act(dev, "/api/bluetooth/connect", "Connecting…") : pair(dev));
  const disconnect = (dev) => act(dev, "/api/bluetooth/disconnect", "Disconnecting…");

  // Pair: the row says where it is; the sheet opens only when the device needs the owner, or to say why it failed.
  let pairingMac = null;
  async function pair(dev) {
    if (pairingMac || busy.has(dev.mac)) return;
    pairingMac = dev.mac;
    busy.set(dev.mac, "Pairing…");
    errors.delete(dev.mac);
    schedule(0);
    let r;
    try { r = await post("/api/bluetooth/pair", { mac: dev.mac }); } catch (e) { r = null; }
    pairingMac = null;
    busy.delete(dev.mac);
    closeSheet();
    if (r && r.ok) {
      haptic("success");
      toast(r.connected === false ? "Paired with " + dev.name + ". " + (r.error || "It isn't connected yet.") : r.note || "Connected to " + dev.name);
      if (stack[stack.length - 1] === "btpair") pop();
    } else if (r && r.code === "AuthenticationCanceled") { /* the owner's own Cancel */ }
    else {
      const why = (r && r.error) || "Bluetooth isn't answering. Try again.";
      haptic("error");
      errors.set(dev.mac, why);
      const s = openSheet("bt-sheet");
      s.append(el("div", "c-title", "Couldn't pair with " + dev.name), el("div", "c-text", why),
        bigBtn("Try again", "primary", () => { closeSheet(); pair(dev); }), bigBtn("OK", "link", closeSheet));
    }
    schedule(300);
  }
  const answer = (body) => post("/api/bluetooth/pair/answer", { mac: pairingMac || adopted, ...body }).then((r) => { if (r && r.ok === false && r.error) toast(r.error); }).catch(() => toast("Bluetooth isn't answering"));
  // A pairing this page did not start itself (Settings was reopened while one runs) is followed too.
  let adopted = null;
  function pairStep(p) {
    if (!p) { if (adopted) { busy.delete(adopted); adopted = null; closeSheet(); } return; }
    if (!pairingMac) adopted = p.mac;
    else if (p.mac !== pairingMac) return;
    busy.set(p.mac, p.step === "connecting" ? "Connecting…" : p.step === "pairing" ? "Pairing…" : "Waiting for you…");
    if (!["confirm", "show", "ask"].includes(p.step)) { if (sheetSig) closeSheet(); return; }
    const sig = wrap().hidden ? "" : sheetSig, now = [p.step, p.passkey, p.ask].join("|");
    if (p.step === "show" && sig === now) {            // only the typed digits changed: no rebuild
      sheetEl().querySelectorAll(".bt-key i").forEach((d, i) => d.classList.toggle("done", i < p.entered));
      return;
    }
    if (sig === now) return;
    const name = p.name || "the device";
    const s = openSheet("bt-sheet");
    sheetSig = now;
    const cancel = bigBtn("Cancel", "link", () => { answer({ cancel: true }); closeSheet(); });
    const key = el("div", "bt-key");
    for (const c of String(p.passkey || "")) key.append(el("i", "", c));
    key.setAttribute("aria-label", String(p.passkey || "").split("").join(" "));
    if (p.step === "confirm") {
      s.append(el("div", "c-title", "Pair with " + name + "?"), el("div", "c-text", p.passkey ? "Check that " + name + " shows this number." : name + " wants to pair with this phone."), ...(p.passkey ? [key] : []),
        bigBtn("Pair", "primary", () => { answer({ accept: true }); closeSheet(); }), cancel);
    } else if (p.step === "show") {
      key.querySelectorAll("i").forEach((d, i) => d.classList.toggle("done", i < p.entered));
      s.append(el("div", "c-title", "Type this code on " + name), el("div", "c-text", "Type it on the device itself, then press Enter or Return."), key, cancel);
    } else {
      const digits = p.ask === "passkey";
      const input = el("input", "st-input");
      Object.assign(input, { placeholder: digits ? "6-digit code" : "PIN", inputMode: digits ? "numeric" : "text", autocapitalize: "off", spellcheck: false, maxLength: digits ? 6 : 16, value: digits ? "" : "0000" });
      input.setAttribute("aria-label", "Pairing code");
      const go = () => { const code = input.value.trim(); if (!code) { input.focus(); return; } answer({ code }); closeSheet(); };
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
      s.append(el("div", "c-title", "Enter the code for " + name),
        el("div", "c-text", digits ? "Type the code " + name + " shows." : "Type the PIN from the device's manual. Many use 0000 or 1234."), input, bigBtn("Pair", "primary", go), cancel);
    }
  }

  // ---- scan and the read loop ----
  async function scan(manual) {
    if (manual) rounds = 0;
    rounds++;
    try { await post("/api/bluetooth/scan", { secs: SCAN_S }); } catch (e) { toast("Couldn't start a scan"); return; }
    scanEnd = Date.now() + SCAN_S * 1000;
    scanned = true;
    schedule(0);
  }
  function schedule(ms) { clearTimeout(timer); timer = setTimeout(tick, ms); }
  async function tick() {
    clearTimeout(timer);
    if (!isOpen()) {                                   // the page closed: the scan ends with it
      if (Date.now() < scanEnd) post("/api/bluetooth/scan", { stop: true }).catch(() => {});
      scanEnd = 0;
      return;
    }
    if (!isPairOpen() && Date.now() < scanEnd) {       // left Pair new device: stop active discovery
      post("/api/bluetooth/scan", { stop: true }).catch(() => {});
      scanEnd = 0;
    }
    await load();
    if (!isOpen()) return tick();
    const left = scanEnd - Date.now();
    if (pairingMac || adopted) schedule(700);
    else if (isPairOpen() && left > 0) schedule(Math.min(2000, left + 200));
    else if (isPairOpen() && scanEnd && left > -6000) schedule(2000);  // a classic device's name arrives after inquiry
    else if (isPairOpen() && last && last.powered && rounds < SCAN_ROUNDS && !document.hidden) scan();
    else schedule(3000);
  }
  // The page loader: read the list, then keep reading while the page is open.
  async function open() {
    rounds = 0; scanned = false;
    await load();
    if (isOpen()) schedule(3000);
  }
  function openPairPage() {
    rounds = 0; scanned = false; showUnnamed = false;
    push("btpair");
    scan(true);
  }

  // ---- controllers ----
  let padSig = "";
  function renderPads(card, pads) {
    const sig = JSON.stringify(pads.map((p) => [p.name, p.kind, p.bus, p.battery, p.charging, p.rumble, p.event]));
    if (sig === padSig && card.children.length) return;        // unchanged: the Rumble buttons stay under the finger
    padSig = sig;
    card.textContent = "";
    for (const p of pads) {
      const bits = [KIND[p.kind] || "Controller", p.bus === "usb" ? "USB" : "Bluetooth"];
      if (p.battery != null) bits.push("Battery " + p.battery + "%" + (p.charging ? " charging" : ""));
      const r = row(p.name, p.rumble ? btn("Rumble", "", async () => {
        let res;
        try { res = await post("/api/bluetooth/rumble", { id: p.event }); } catch (e) { res = null; }
        if (!res || res.ok === false) { haptic("error"); toast((res && res.error) || "Rumble failed"); }
      }) : null, bits.join(" · "));
      card.append(r);
    }
    const hint = row("Steam picks these up for Big Picture and games, with the matching button glyphs");
    hint.querySelector(".grow span").className = "dim";
    card.append(hint);
  }

  // ---- the device's own page ----
  let infoMac = null, infoSig = "", infoPage = null;
  const infoDev = () => (last && last.devices || []).find((d) => d.mac === infoMac) || null;
  const leaveInfo = () => { if (stack[stack.length - 1] === "btdevice") pop(); };
  function openInfo(dev) {
    infoMac = dev.mac; infoSig = "";
    push("btdevice");
    renderInfo();
  }
  function setTitle(text) {
    infoPage.title = text;
    for (const q of [".st-ntitle", ".st-title"]) { const t = infoPage.el.querySelector(q); if (t) t.textContent = text; }
  }
  function renameSheet(dev) {
    const s = openSheet("bt-sheet");
    const input = el("input", "st-input");
    Object.assign(input, { value: dev.unnamed ? "" : dev.name, placeholder: dev.ownName || "Name", maxLength: 64, spellcheck: false });
    input.setAttribute("aria-label", "Device name");
    const save = async () => {
      let r;
      try { r = await post("/api/bluetooth/rename", { mac: dev.mac, name: input.value.trim() }); } catch (e) { r = null; }
      closeSheet();
      if (!r || r.ok === false) { haptic("error"); toast((r && r.error) || "Couldn't rename the device"); }
      load();
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });
    s.append(el("div", "c-title", "Name"), el("div", "c-text", "Only this phone uses the name. Leave it empty for the device's own name."), input,
      bigBtn("Save", "primary", save), bigBtn("Cancel", "link", closeSheet));
    setTimeout(() => input.focus(), 50);
  }
  function tapRow(label, value, fn) {
    const r = el("button", "st-row st-nav-row");
    r.type = "button";
    const g = el("div", "grow");
    g.append(el("span", "", label));
    r.append(g, el("span", "mono-v", value));
    r.onclick = () => { haptic("tap"); fn(); };
    return r;
  }
  function renderInfo() {
    if (!infoPage || !stack.includes("btdevice")) return;
    const dev = infoDev();
    if (!dev) { leaveInfo(); return; }                       // forgotten, or gone from the list
    const sig = devSig(dev) + JSON.stringify([dev.trusted, dev.typeSet, dev.profiles]);
    if (sig === infoSig) return;
    infoSig = sig;
    setTitle(dev.name);
    const { main, link, about, forget } = infoCards;
    for (const c of [main, link, about, forget]) c.textContent = "";
    const head = devRow(dev, null, () => {});
    head.classList.add("bt-head-row");
    main.append(head, tapRow("Name", dev.unnamed ? "Not set" : dev.name, () => renameSheet(dev)),
      tapRow("Type", (TYPE_NAME[dev.type] || "Other") + (dev.typeSet ? "" : " (automatic)"), () => choiceSheet({
        title: "Device type", haptic, cur: dev.typeSet ? dev.type : "auto", note: "Changes the icon. A game controller also shows under Controllers.",
        items: [["auto", "Automatic"], ...TYPES],
        onPick: async (type) => { try { await post("/api/bluetooth/type", { mac: dev.mac, type }); } catch (e) { toast("Couldn't change the type"); } load(); },
      })));
    if (dev.paired) {
      const b = busy.has(dev.mac) ? null : dev.connected ? btn("Disconnect", "", () => disconnect(dev)) : btn("Connect", "primary", () => connect(dev));
      link.append(row(dev.connected ? "Connected" : "Not connected", b));
      link.append(row("Connect automatically", toggle(dev.trusted, (on) => post("/api/bluetooth/trust", { mac: dev.mac, on }), "Couldn't change it"),
        "When the device is switched on near this phone"));
    } else if (!busy.has(dev.mac)) link.append(row("Not paired", btn("Pair", "primary", () => pair(dev))));
    else link.append(row(busy.get(dev.mac)));
    const bat = battery(dev);
    if (dev.connected && bat != null) about.append(row("Battery", bat + "%"));
    for (const p of dev.profiles || []) about.append(row(PROFILE[p] || p, "Supported"));
    about.append(row("Connection", dev.le ? "Bluetooth Low Energy" : "Bluetooth"), row("Address", dev.mac));
    if (dev.paired) {
      const f = armedBtn("Forget this device", "Tap again to forget", "link danger-text", async () => {
        const r = await act(dev, "/api/bluetooth/forget", "Forgetting…", "Forgotten");
        if (r && r.ok !== false) { errors.delete(dev.mac); leaveInfo(); }
      });
      const fr = el("div", "st-row bt-forget");
      fr.append(f);
      forget.append(fr);
    }
    forget.parentElement.style.display = dev.paired ? "" : "none";
  }

  let built = false, addCard, padCard, mineCard, otherCard, pairPage, infoCards;
  function build() {
    if (built) return;
    built = true;
    const body = pages.bluetooth.body;
    addCard = group("bt-add", "", body);
    const addBtn = el("button", "st-row st-nav-row bt-add-row");
    addBtn.type = "button";
    const plusIc = el("span", "st-ric bt-ic on");
    plusIc.style.setProperty("--c", "#0A84FF");
    plusIc.innerHTML = PLUS;
    const addGrow = el("div", "grow");
    addGrow.append(el("span", "", "Pair new device"));
    addBtn.append(plusIc, addGrow);
    addBtn.onclick = () => { haptic("tap"); openPairPage(); };
    addCard.append(addBtn);
    mineCard = group("bt-mine", "My devices", body);
    padCard = group("bt-pads", "Controllers", body);

    pairPage = makePage("btpair", "Pair new device", () => { load(); });
    otherCard = group("bt-other", "Available devices", pairPage.body);

    infoPage = makePage("btdevice", "Device", () => { infoSig = ""; renderInfo(); });
    const ib = infoPage.body;
    infoCards = { main: group("bt-i-main", "", ib), link: group("bt-i-link", "", ib), about: group("bt-i-about", "About", ib), forget: group("bt-i-forget", "", ib) };
    watchFinger(body);
    watchFinger(pairPage.body);
    watchFinger(ib);
  }
  function show(card, on) { card.parentElement.style.display = on ? "" : "none"; }

  // a finger on the page: hold the redraws, and catch up when it lifts
  let fingerDown = false, missed = false;
  function watchFinger(body) {
    body.addEventListener("pointerdown", () => { fingerDown = true; }, true);
    const up = () => { if (!fingerDown) return; fingerDown = false; if (missed) { missed = false; setTimeout(() => { if (isOpen()) load(); }, 120); } };
    body.addEventListener("pointerup", up, true);
    body.addEventListener("pointercancel", up, true);
  }
  // rows of one card kept by MAC; sig: what the row shows, so an unchanged device is left alone
  const rowsOf = new Map();          // card -> Map(mac -> {r, sig})
  function syncRows(card, devs, make, before) {
    let m = rowsOf.get(card);
    if (!m) { m = new Map(); rowsOf.set(card, m); }
    const want = new Set(devs.map((d) => d.mac));
    for (const [mac, x] of m) if (!want.has(mac)) { x.r.remove(); m.delete(mac); }
    for (const dev of devs) {
      const sig = devSig(dev), x = m.get(dev.mac);
      if (x && x.sig === sig && x.r.parentNode === card) continue;
      const r = make(dev);
      if (x && x.r.parentNode === card) x.r.replaceWith(r);
      else if (before && before.parentNode === card) card.insertBefore(r, before);     // new ones at the end of their part
      else card.append(r);
      m.set(dev.mac, { r, sig });
    }
  }
  // a row of a card that is not a device (a header, a hint): made once, replaced only when its text changes
  function fixedRow(card, cls, want, sig, make) {
    let r = card.querySelector("." + cls);
    if (!want) { if (r) r.remove(); return null; }
    if (r && r.dataset.sig === sig) return r;
    const n = make();
    n.classList.add(cls);
    n.dataset.sig = sig;
    if (r) r.replaceWith(n); else card.append(n);
    return n;
  }

  let powerSw = null, powerRow = null, powerBusy = false;
  async function load() {
    const card = cards.bluetooth;
    build();
    let b, c;
    try {
      [b, c] = await Promise.all([api("/api/bluetooth"), api("/api/bluetooth/controllers").catch(() => null)]);
    } catch (e) { powerSw = powerRow = null; card.textContent = ""; card.append(row("Bluetooth isn't answering", null, "Try again in a moment")); return; }
    pairStep(b.pairing);                               // the sheet is not on the page: it follows even with a finger down
    if (fingerDown) { missed = true; return; }
    last = b;
    if (!powerSw || !powerRow.isConnected) {
      powerSw = toggle(b.powered, async (on) => {
        powerBusy = true;
        try { return await post("/api/bluetooth/power", { on }); }       // a failure: the switch goes back and says why
        finally { powerBusy = false; setTimeout(() => { if (isOpen()) { if (on) open(); else load(); } }, 1000); }
      }, "Couldn't change Bluetooth");
      powerRow = row("Bluetooth", powerSw);
      card.textContent = "";
      card.append(powerRow);
    } else if (!powerBusy) {
      powerSw.classList.toggle("on", !!b.powered);
      powerSw.setAttribute("aria-checked", String(!!b.powered));
    }
    const sub = b.unavailable ? "Bluetooth isn't ready on this phone right now" : "";
    let subEl = powerRow.querySelector(".grow .dim");
    if (sub && !subEl) { subEl = el("span", "dim"); powerRow.querySelector(".grow").append(subEl); }
    if (subEl) { subEl.textContent = sub; subEl.hidden = !sub; }

    const pads = (c && c.controllers) || [];
    show(addCard, b.powered);
    show(padCard, b.powered && pads.length > 0);
    show(mineCard, b.powered);
    if (!b.powered) {
      leaveInfo();
      if (stack[stack.length - 1] === "btpair") pop();
      return;
    }
    renderPads(padCard, pads);
    padBattery = Object.fromEntries(pads.filter((p) => p.mac && p.battery != null).map((p) => [p.mac, p.battery]));

    const devs = b.devices || [];
    for (const mac of [...errors.keys()]) if (!devs.some((d) => d.mac === mac)) errors.delete(mac);
    const mine = devs.filter((d) => d.paired);
    const other = devs.filter((d) => !d.paired);
    const emptyMine = mineCard.querySelector(".bt-empty");
    if (!mine.length && !emptyMine) { const r = row("No paired devices", null, "Tap Pair new device above"); r.classList.add("bt-empty"); mineCard.prepend(r); }
    if (mine.length && emptyMine) emptyMine.remove();
    syncRows(mineCard, mine, (dev) => {
      const acts = el("div", "bt-acts");
      const fg = armedBtn("Forget", "Confirm", "link danger-text bt-fg-btn", async () => {
        const r = await act(dev, "/api/bluetooth/forget", "Forgetting…", "Forgotten");
        if (r && r.ok !== false) errors.delete(dev.mac);
      });
      const info = el("button", "bt-info");
      info.type = "button";
      info.innerHTML = INFO;
      info.setAttribute("aria-label", "Details for " + dev.name);
      info.onclick = () => { haptic("tap"); openInfo(dev); };
      acts.append(fg, info);
      return devRow(dev, acts, () => (dev.connected ? disconnect(dev) : connect(dev)));
    });

    // Pair new device subpage: live scan list
    const scanning = Date.now() < scanEnd || b.discovering;
    const head = fixedRow(otherCard, "bt-head", true, String(scanning), () => row(scanning ? "Searching…" : "Nearby devices",
      scanning ? null : btn("Scan", "", () => scan(true))));
    if (otherCard.firstChild !== head) otherCard.prepend(head);
    const named = other.filter((d) => !d.unnamed), unnamed = other.filter((d) => d.unnamed);
    const more = fixedRow(otherCard, "bt-more", unnamed.length > 0, unnamed.length + "|" + showUnnamed, () => {
      const r = el("button", "st-row");
      r.type = "button";
      const g = el("div", "grow");
      g.append(el("span", "dim", showUnnamed ? "Hide unnamed devices" : unnamed.length === 1 ? "1 unnamed device" : unnamed.length + " unnamed devices"));
      r.append(g);
      r.onclick = () => { haptic("tap"); showUnnamed = !showUnnamed; load(); };
      return r;
    });
    const pairRow = (dev) => devRow(dev, busy.has(dev.mac) ? null : btn("Pair", "", () => pair(dev)), () => pair(dev));
    syncRows(otherCard, [...named, ...(showUnnamed ? unnamed : [])], pairRow, more);
    if (more && showUnnamed) for (const d of unnamed) { const x = rowsOf.get(otherCard).get(d.mac); if (x) otherCard.append(x.r); }
    const hint = fixedRow(otherCard, "bt-hint", scanned && !scanning && !other.length, "1", () => row("No devices found", null, "Make sure the device is in pairing mode and tap Scan"));
    if (hint) otherCard.append(hint);
    renderInfo();
  }
  return open;
}
