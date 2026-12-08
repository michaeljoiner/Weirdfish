// Bluetooth for Settings > Bluetooth (board #304; routes in system.mjs handle(), docs/API.md "Bluetooth").
// BlueZ over D-Bus through busctl: one GetManagedObjects call reads the adapter and every device; pair, connect,
// disconnect, forget, rename and trust are single calls with BlueZ's own error text, turned into plain words by
// btError. Pairing runs shell/btpair.py (a KeyboardDisplay agent for one Pair() call) and keeps its step in `pairing`,
// which GET /api/bluetooth carries, so the page can show the passkey or ask for a code. The adapter is left
// bondable (Pairable), as on any phone; nothing here treats one device or service differently from another.

import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { ENV, PHONE_DIR, settings, saveSettings, run } from "./util.mjs";
import { notify, rpc as notifRpc } from "./notifications.mjs";

export const MAC_RE = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i;
const BLUEZ = "org.bluez";
const DEV = "org.bluez.Device1", ADAPTER = "org.bluez.Adapter1";
const UUID_BATTERY = "00002a19-0000-1000-8000-00805f9b34fb";
const devPath = (adapter, mac) => `${adapter}/dev_${mac.toUpperCase().replace(/:/g, "_")}`;
let adapterPath = "/org/bluez/hci0";

const busctl = (args, timeout = 8000) => run("busctl", ["--system", ...args], { timeout });
const call = (objPath, iface, method, args = [], secs = 25) =>
  busctl([`--timeout=${secs}`, "call", BLUEZ, objPath, iface, method, ...args], (secs + 3) * 1000);
const setProp = (objPath, iface, prop, sig, value) => busctl(["set-property", BLUEZ, objPath, iface, prop, sig, String(value)]);
// busctl says "Call failed: <text>" or "Failed to set property ...: <text>"
const failText = (r) => (r.err || r.out || "").split("\n").pop().replace(/^(Call failed|Failed to [^:]*):\s*/i, "").trim();

// ---- what a device is ---------------------------------------------------------

// `type` is what the row's icon shows; `kind` (controller, audio, keyboard, mouse, phone, computer, other) is the
// older, coarser field other modules and the Controllers card read.
export const BT_TYPES = ["headphones", "speaker", "car", "controller", "keyboard", "mouse", "phone", "computer", "watch", "other"];
const KIND_OF = { headphones: "audio", speaker: "audio", car: "audio", watch: "other" };
export const kindOfType = (type) => KIND_OF[type] || type;
const PAD_NAME = /controller|gamepad|joy-con|dualsense|dualshock|xbox|gamesir|8bitdo/i;

// From BlueZ's Icon (class of device or LE appearance), the class itself (a classic device found by inquiry has it
// before its name arrives), the LE appearance, and for devices that announce none of these, the name.
export function btType(icon, name, cls = null, appearance = null) {
  if (icon === "input-gaming" || PAD_NAME.test(name)) return "controller";
  if (icon === "audio-headset" || icon === "audio-headphones") return "headphones";
  if (/^audio-/.test(icon)) return /car\b|carplay|android auto/i.test(name) ? "car" : "speaker";
  if (icon === "input-keyboard") return "keyboard";
  if (icon === "input-mouse" || icon === "input-tablet") return "mouse";
  if (icon === "phone") return "phone";
  if (icon === "computer") return "computer";
  if (cls != null) {
    const major = (cls >> 8) & 0x1f, minor = (cls >> 2) & 0x3f;
    if (major === 5 && ((minor & 0x0f) === 1 || (minor & 0x0f) === 2)) return "controller";   // joystick, gamepad
    if (major === 5 && (minor & 0x30) === 0x10) return "keyboard";
    if (major === 5 && (minor & 0x30) === 0x20) return "mouse";
    if (major === 4) return minor === 8 ? "car" : [1, 2, 6].includes(minor) ? "headphones" : "speaker";
    if (major === 7 && minor === 1) return "watch";
    if (major === 2) return "phone";
    if (major === 1) return "computer";
  }
  if (appearance != null) {
    const cat = appearance >> 6, sub = appearance & 0x3f;
    if (cat === 15) return sub === 1 ? "keyboard" : sub === 2 ? "mouse" : sub === 3 || sub === 4 ? "controller" : "other";
    if (cat === 37) return "headphones";            // wearable audio: earbuds, headsets, headphones
    if (cat === 33) return "speaker";               // audio sink
    if (cat === 3) return "watch";
    if (cat === 1) return "phone";
    if (cat === 2) return "computer";
  }
  return "other";
}
export const btKind = (icon, name, cls = null, appearance = null) => kindOfType(btType(icon, name, cls, appearance));

// Nameless LE advertisers that are never something to pair: Apple's Continuity and iBeacon frames (company 0x004c),
// Tile (0xfeed, 0xfeec, 0xfd84) and Eddystone (0xfeaa).
function btBeacon(companies, uuids) {
  return companies.some((c) => Number(c) === 0x004c) || uuids.some((u) => /^0000(feed|feec|fd84|feaa)-/i.test(String(u)));
}

// Which devices the list shows. Paired, connected and properly named devices always. A device without a name yet
// (its alias is its address) is shown when it is a classic (BR/EDR) device with a class of device, has an icon, or
// looks like a controller: a classic pad's name only arrives by a remote name request after the inquiry, so while
// a scan runs it has its class and no name (#46, the owner's GameSir-G8+). Nameless LE beacons stay hidden.
const BT_LABEL = { headphones: "Headphones", speaker: "Speaker", car: "Car", controller: "Controller", keyboard: "Keyboard", mouse: "Mouse", phone: "Phone", computer: "Computer", watch: "Watch" };
const macLike = (name, mac) => !name || name.replace(/-/g, ":").toUpperCase() === mac;
export function btVisible(d) {
  if (d.paired || d.connected) return true;
  if (d.named && !macLike(d.name, d.mac)) return true;
  return !d.beacon && (d.classic || d.icon || d.kind === "controller");
}
export function btLabel(d) {
  if (!macLike(d.name, d.mac)) return d;
  return { ...d, name: (BT_LABEL[d.type] || "Device") + " " + d.mac.slice(-5), unnamed: true };
}

// What a device can do here, from its service UUIDs (the info page lists these).
const PROFILES = [["audio", /^0000110[ab]-/], ["calls", /^0000111[e8]-|^00001108-/], ["input", /^00001124-|^00001812-/]];
const profilesOf = (uuids) => PROFILES.filter(([, re]) => uuids.some((u) => re.test(u))).map(([id]) => id);

// The answer of GetManagedObjects (busctl --json=short, data[0]) as { path, powered, discovering, devices }.
// types: the owner's own choice of type per MAC (settings.btTypes). null when there is no adapter.
export function parseObjects(data, types = {}) {
  const v = (o, k) => (o && o[k] ? o[k].data : undefined);
  let adapter = null;
  const devices = [], gattBattery = new Map();
  for (const [obj, ifs] of Object.entries(data || {})) {
    if (ifs[ADAPTER] && !adapter) {
      adapter = { path: obj, powered: !!v(ifs[ADAPTER], "Powered"), discovering: !!v(ifs[ADAPTER], "Discovering") };
    }
    const ch = ifs["org.bluez.GattCharacteristic1"];
    if (ch && String(v(ch, "UUID")).toLowerCase() === UUID_BATTERY) {
      const m = obj.match(/^(\/org\/bluez\/hci\d+\/dev_[0-9A-F_]+)\//), val = v(ch, "Value");
      if (m) gattBattery.set(m[1], { path: obj, value: Array.isArray(val) && val.length ? Number(val[0]) : null });
    }
  }
  for (const [obj, ifs] of Object.entries(data || {})) {
    const d = ifs[DEV];
    if (!d || !/^\/org\/bluez\/hci\d+\/dev_/.test(obj)) continue;
    const bat = v(ifs["org.bluez.Battery1"], "Percentage"), gb = gattBattery.get(obj);
    const mac = String(v(d, "Address") || "").toUpperCase();
    const cls = typeof v(d, "Class") === "number" ? v(d, "Class") : null;
    const appearance = typeof v(d, "Appearance") === "number" ? v(d, "Appearance") : null;
    const icon = String(v(d, "Icon") || ""), own = String(v(d, "Name") || "");
    const uuids = (v(d, "UUIDs") || []).map((u) => String(u).toLowerCase());
    const auto = btType(icon, own, cls, appearance);
    const type = BT_TYPES.includes(types[mac]) ? types[mac] : auto;
    devices.push({
      mac, name: String(v(d, "Alias") || own || ""), named: v(d, "Name") != null,
      paired: !!(v(d, "Paired") || v(d, "Bonded")), trusted: !!v(d, "Trusted"), connected: !!v(d, "Connected"),
      kind: kindOfType(type), type, typeSet: BT_TYPES.includes(types[mac]),
      battery: typeof bat === "number" ? bat : gb && gb.value != null && gb.value <= 100 ? gb.value : null,
      rssi: typeof v(d, "RSSI") === "number" ? v(d, "RSSI") : null,
      le: cls == null, ownName: own, profiles: profilesOf(uuids),
      classic: cls != null, icon: !!icon, gatt: gb ? gb.path : null,
      beacon: btBeacon(Object.keys(v(d, "ManufacturerData") || {}), [...uuids, ...Object.keys(v(d, "ServiceData") || {})]),
    });
  }
  return adapter ? { ...adapter, devices } : null;
}

async function bluezObjects() {
  const r = await busctl(["--json=short", "call", BLUEZ, "/", "org.freedesktop.DBus.ObjectManager", "GetManagedObjects"]);
  if (!r.ok) return null;
  let bz = null;
  try { bz = parseObjects(JSON.parse(r.out).data[0], settings.btTypes || {}); } catch { return null; }
  if (bz) adapterPath = bz.path;
  return bz;
}

// ---- battery --------------------------------------------------------------------
// Battery1 when BlueZ has it (its battery plugin, or PipeWire for HFP headsets). bluetoothd may run without the
// battery plugin (--noplugin=battery in a service drop-in), so for the rest:
// the kernel's HID battery (/sys/class/power_supply/<name with the address>), then the GATT battery level of a
// paired, connected LE device, read here at most every five minutes. Never for a device that is not paired.
const SUPPLY = "/sys/class/power_supply";
async function kernelBatteries() {
  const out = new Map();
  let names = [];
  try { names = await fsp.readdir(SUPPLY); } catch { return out; }
  await Promise.all(names.map(async (n) => {
    const m = n.toUpperCase().match(/([0-9A-F]{2}:){5}[0-9A-F]{2}/);
    if (!m) return;
    const c = Number((await fsp.readFile(path.join(SUPPLY, n, "capacity"), "utf8").catch(() => "")).trim());
    if (Number.isFinite(c) && c >= 0 && c <= 100) out.set(m[0], c);
  }));
  return out;
}
const gattReadAt = new Map();
function refreshGattBattery(d) {
  if (!d.gatt || !d.paired || !d.connected) return;
  if (Date.now() - (gattReadAt.get(d.mac) || 0) < 300000) return;
  gattReadAt.set(d.mac, Date.now());
  call(d.gatt, "org.bluez.GattCharacteristic1", "ReadValue", ["a{sv}", "0"], 8).catch(() => {});   // the next read has Value
}

// ---- the list -------------------------------------------------------------------

export function publicDevice({ named, classic, icon, beacon, gatt, ...d }) { return btLabel(d); }
const order = (a, b) => (b.connected - a.connected) || (b.paired - a.paired) || (!!a.unnamed - !!b.unnamed)
  || ((b.kind === "controller") - (a.kind === "controller")) || ((b.rssi ?? -999) - (a.rssi ?? -999)) || a.name.localeCompare(b.name);

export async function bluetooth() {
  const bz = await bluezObjects();
  if (!bz) return { powered: false, discovering: false, devices: [], unavailable: true, pairing: null };
  if (!bz.powered) return { powered: false, discovering: false, devices: [], pairing: null };
  const shown = bz.devices.filter(btVisible);
  if (shown.some((d) => d.connected && d.battery == null)) {
    const kb = await kernelBatteries();
    for (const d of shown) {
      if (!d.connected || d.battery != null) continue;
      if (kb.has(d.mac)) d.battery = kb.get(d.mac); else refreshGattBattery(d);
    }
  }
  return { powered: true, discovering: bz.discovering, devices: shown.map(publicDevice).sort(order), pairing: publicPairing() };
}

// For the Controllers card (system.mjs controllers()): BlueZ's battery per MAC, for pads the kernel has none for.
export async function btBatteries() {
  const bz = await bluezObjects();
  return new Map(((bz && bz.devices) || []).filter((d) => d.battery != null).map((d) => [d.mac, d.battery]));
}

// ---- errors in plain words ----------------------------------------------------------
// code: the last part of an org.bluez.Error name (from btpair.py) or ""; text: BlueZ's message.
export function btError(code, text = "") {
  const s = `${code} ${text}`;
  if (/DoesNotExist|UnknownObject|Unknown object|doesn't exist/i.test(s)) return "That device is no longer in range. Put it in pairing mode and scan again.";
  if (/AuthenticationCanceled|cancel/i.test(s)) return "Pairing was cancelled.";
  if (/AuthenticationRejected/i.test(s)) return "The device refused to pair.";
  if (/AuthenticationTimeout|timed out/i.test(s)) return "The device didn't answer in time. Put it in pairing mode and try again.";
  if (/AuthenticationFailed/i.test(s)) return "Pairing failed. Check the code, or put the device back in pairing mode and try again.";
  if (/key-missing|connection-refused/i.test(s)) return "The device has forgotten this phone. Forget it here, then pair it again.";
  if (/profile-unavailable|NotAvailable|NotSupported/i.test(s)) return "The device has nothing this phone can connect to right now.";
  if (/page-timeout|Host is down|ConnectionAttemptFailed|connection-timeout|connection-unknown|abort/i.test(s)) return "Couldn't reach the device. Make sure it's switched on and close by.";
  if (/InProgress|in progress|busy/i.test(s)) return "Bluetooth is busy. Try again in a moment.";
  if (/NotReady|not ready|not powered/i.test(s)) return "Turn Bluetooth on first.";
  if (/rfkill|blocked/i.test(s)) return "Bluetooth is blocked. Turn off Airplane mode and try again.";
  return "Couldn't connect to the device.";
}
const fail = (code, text) => ({ ok: false, error: btError(code, text), code: code || "Failed", detail: String(text || "").slice(0, 200) });

// ---- scan -----------------------------------------------------------------------
// BlueZ's interleaved discovery (classic inquiry and LE) for secs seconds, 30 by default: classic devices answer the
// inquiry in turns of about 5 s and get their names after it, so short scans miss them. bluetoothctl holds the
// discovery session; ending the process ends the scan (the page leaving, or a pairing: an inquiry in the air makes
// paging a classic device slow or fail).
let scanProc = null;
export function stopScan() {
  const p = scanProc;
  scanProc = null;
  if (p) { try { p.kill("SIGTERM"); } catch { /* gone */ } }
  return { ok: true };
}
export function btScan(secs) {
  if (pairing) return { ok: true, skipped: true };
  stopScan();
  const t = String(Math.max(4, Math.min(60, Math.round(Number(secs) || 30))));
  const p = spawn("bluetoothctl", ["--timeout", t, "scan", "on"], { env: ENV, stdio: "ignore" });
  p.on("error", () => {});
  p.on("exit", () => { if (scanProc === p) scanProc = null; });
  scanProc = p;
  // Other devices can find the phone while the owner has the page open and scanning, as on Android and iOS. It
  // lapses by itself three minutes after the last scan round.
  setProp(adapterPath, ADAPTER, "DiscoverableTimeout", "u", 180).then(() => setProp(adapterPath, ADAPTER, "Discoverable", "b", true)).catch(() => {});
  return { ok: true };
}

// ---- pair -----------------------------------------------------------------------
// One pairing at a time. step: pairing | confirm (both show `passkey`: yes or no) | show (type `passkey` on the
// device; `entered` digits so far) | ask (`ask`: "pin" or "passkey" to type here) | connecting.
let pairing = null;
const publicPairing = () => (pairing ? { mac: pairing.mac, name: pairing.name, step: pairing.step, passkey: pairing.passkey || null, entered: pairing.entered || 0, ask: pairing.ask || null, incoming: !!pairing.incoming } : null);
const PAIR_S = 60;

function runAgent(p) {
  return new Promise((resolve) => {
    let result = null;
    const child = spawn("python3", [path.join(PHONE_DIR, "shell/btpair.py"), p.mac, String(PAIR_S)], { env: ENV, stdio: ["pipe", "pipe", "ignore"] });
    p.send = (line) => { try { child.stdin.write(line + "\n"); } catch { /* ended */ } };
    child.stdin.on("error", () => {});
    const kill = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, (PAIR_S + 8) * 1000);
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.ev === "confirm") Object.assign(p, { step: "confirm", passkey: ev.passkey });
      else if (ev.ev === "show") Object.assign(p, { step: "show", passkey: ev.passkey, entered: ev.entered || 0 });
      else if (ev.ev === "ask") {
        // an old pad with a fixed PIN has no way to show one: 0000, as before (#1090)
        if (ev.kind === "pin" && p.kind === "controller") p.send("code 0000");
        else Object.assign(p, { step: "ask", ask: ev.kind, passkey: null });
      } else if (ev.ev === "paired") result = { ok: true };
      else if (ev.ev === "error") result = fail(ev.code, ev.text);
    });
    child.on("error", () => { clearTimeout(kill); resolve(fail("Failed", "the pairing helper did not start")); });
    child.on("close", () => { clearTimeout(kill); resolve(result || fail("Failed", "the pairing helper stopped")); });
  });
}

export async function btPair(mac) {
  if (pairing) return pairing.mac === mac ? { ok: false, error: "Already pairing this device.", code: "InProgress" } : fail("InProgress");
  const p = pairing = { mac, name: "", kind: "other", step: "pairing" };
  try {
    stopScan();
    const bz = await bluezObjects();
    if (!bz || !bz.powered) return fail("NotReady");
    const d = bz.devices.find((x) => x.mac === mac);
    if (!d) return fail("DoesNotExist");
    Object.assign(p, { name: publicDevice(d).name, kind: d.kind });
    const dp = devPath(bz.path, mac);
    // Bondable: with Pairable (the kernel's bondable flag) off an LE device gets no keys and cannot reconnect
    // (net/bluetooth/smp.c, HCI_BONDABLE). It stays on afterwards, like on any phone.
    await setProp(bz.path, ADAPTER, "Pairable", "b", true);
    // Trusted first: pads that connect back the moment they are paired (DualSense, DualShock 4, Switch Pro) are let
    // in after the agent has gone, and every device reconnects by itself later. Taken back if the pairing fails.
    await setProp(dp, DEV, "Trusted", "b", true);
    const r = d.paired ? { ok: true } : await runAgent(p);
    if (!r.ok) {
      await setProp(dp, DEV, "Trusted", "b", false);
      return r;
    }
    p.step = "connecting";
    const c = await connectPaired(bz.path, { ...d, paired: true });
    return c.ok ? { ...c, paired: true } : { ok: true, paired: true, connected: false, error: c.error, code: c.code };
  } finally {
    if (pairing === p) pairing = null;
  }
}

// ---- pairing a device starts ------------------------------------------------------
// btpair.py --listen stays registered as BlueZ's default agent, so a laptop, a car or a device that lost its keys can
// ask to pair and the owner gets asked: the request becomes `pairing` with incoming: true (the Bluetooth page shows
// the same sheets) and a notification that opens the page. Nothing is accepted without the owner's yes. The helper
// ends when bluetoothd goes away and is started again here.
let listener = null, listenT = null;
export function startAgent() {
  if (listener || listenT) return;
  let child;
  try { child = spawn("python3", [path.join(PHONE_DIR, "shell/btpair.py"), "--listen"], { env: ENV, stdio: ["pipe", "pipe", "ignore"] }); } catch { return; }
  listener = child;
  child.stdin.on("error", () => {});
  const send = (line) => { try { child.stdin.write(line + "\n"); } catch { /* ended */ } };
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    // BlueZ switches Pairable off when the last agent goes (seen on 5.88); with this one registered it stays on
    if (ev.ev === "listening") { setProp(adapterPath, ADAPTER, "Pairable", "b", true).catch(() => {}); return; }
    if (ev.ev === "cancel") { if (pairing && pairing.incoming) endIncoming(pairing); return; }
    if (!["confirm", "show", "ask"].includes(ev.ev) || !MAC_RE.test(ev.mac || "")) return;
    let p = pairing;
    if (p && !(p.incoming && p.mac === ev.mac)) { if (ev.ev !== "show") send("no"); return; }     // busy with another pairing
    const fresh = !p;
    if (fresh) p = pairing = { mac: ev.mac, name: "", kind: "other", step: "pairing", incoming: true, send };
    if (ev.ev === "confirm") Object.assign(p, { step: "confirm", passkey: ev.passkey || null });
    else if (ev.ev === "show") Object.assign(p, { step: "show", passkey: ev.passkey, entered: ev.entered || 0 });
    else Object.assign(p, { step: "ask", ask: ev.kind, passkey: null });
    if (fresh) watchIncoming(p);
  });
  const again = () => {
    if (listener !== child) return;
    listener = null;
    if (pairing && pairing.incoming) endIncoming(pairing);
    listenT = setTimeout(() => { listenT = null; startAgent(); }, 15000);
    if (listenT.unref) listenT.unref();
  };
  child.on("error", again);
  child.on("close", again);
}
function endIncoming(p) {
  if (pairing === p) pairing = null;
  if (p.note) notifRpc("close", { id: p.note }).catch(() => {});
  p.note = null;
}
async function watchIncoming(p) {
  const bz0 = await bluezObjects();
  const d0 = bz0 && bz0.devices.find((x) => x.mac === p.mac);
  if (d0) Object.assign(p, { name: publicDevice(d0).name, kind: d0.kind });
  if (pairing !== p) return;
  try {
    const n = await notify({ app: "Bluetooth", title: "Bluetooth pairing request", body: `${p.name || "A device"} wants to pair with this phone. Tap to answer.`, urgency: "critical", tag: "bt-pair", navigate: { view: "settings", section: "bluetooth" } });
    if (n && n.id != null) { if (pairing === p) p.note = n.id; else notifRpc("close", { id: n.id }).catch(() => {}); }
  } catch { /* no notification service: the page still shows the sheet */ }
  for (let i = 0; i < 90 && pairing === p; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (pairing !== p) return;
    const bz = await bluezObjects();
    const d = bz && bz.devices.find((x) => x.mac === p.mac);
    if (d && d.paired) {               // done: let it reconnect by itself from now on, like a pairing started here
      await setProp(devPath(bz.path, p.mac), DEV, "Trusted", "b", true);
      break;
    }
  }
  endIncoming(p);
}

// The owner's answer to the sheet: {accept: true|false}, {code: "0000"} or {cancel: true}.
export function btAnswer(body) {
  const p = pairing, r = answerPairing(body);
  // a request the device started: a refusal ends it here (BlueZ sends nothing more); a yes is followed by watchIncoming
  if (p && p.incoming && r.ok && (body.cancel || body.accept === false)) endIncoming(p);
  return r;
}
function answerPairing(body) {
  const p = pairing;
  if (!p || !p.send || (body.mac && String(body.mac).toUpperCase() !== p.mac)) return { ok: false, error: "No pairing is waiting." };
  if (body.cancel) { p.send("cancel"); return { ok: true }; }
  if (p.step === "confirm" && typeof body.accept === "boolean") { p.send(body.accept ? "yes" : "no"); p.step = "pairing"; return { ok: true }; }
  if (p.step === "ask" && typeof body.code === "string") {
    const code = body.code.trim();
    if (p.ask === "passkey" ? !/^\d{1,6}$/.test(code) : !/^[\x21-\x7e]{1,16}$/.test(code)) return { ok: false, error: p.ask === "passkey" ? "Enter up to 6 digits." : "Enter 1 to 16 letters or digits." };
    p.send("code " + code);
    p.step = "pairing";
    return { ok: true };
  }
  if (body.accept === false) { p.send("cancel"); return { ok: true }; }
  return { ok: false, error: "No pairing is waiting." };
}

// ---- connect, disconnect, forget, rename, type ------------------------------------------

// After an audio device connects: wait for its PipeWire sink and make it the output. WirePlumber does this by itself
// unless an output was picked by hand before (a stored default wins over a new device); then it is set here. When
// the device disconnects PipeWire falls back to the speakers.
async function audioRoute(mac) {
  const tag = mac.replace(/:/g, "_");
  for (let i = 0; i < 12; i++) {
    const sinks = (await run("pactl", ["list", "short", "sinks"], { timeout: 3000 })).out.split("\n").map((l) => l.split("\t")[1]).filter(Boolean);
    const sink = sinks.find((s) => s.startsWith("bluez_output.") && s.includes(tag));
    if (sink) {
      const cur = (await run("pactl", ["get-default-sink"], { timeout: 3000 })).out.trim();
      if (cur !== sink) await run("pactl", ["set-default-sink", sink], { timeout: 3000 });
      return true;
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  return false;
}

async function connectPaired(adapter, d) {
  const r = await call(devPath(adapter, d.mac), DEV, "Connect", [], 25);
  const text = failText(r);
  if (!r.ok && !/AlreadyConnected|already connected/i.test(text)) return fail("", text);
  if (d.kind === "audio" && !(await audioRoute(d.mac))) return { ok: true, connected: true, audio: false, note: "Connected, but no sound output came up for it." };
  return { ok: true, connected: true, ...(d.kind === "audio" ? { audio: true } : {}) };
}

export async function btConnect(mac) {
  const bz = await bluezObjects();
  if (!bz || !bz.powered) return fail("NotReady");
  const d = bz.devices.find((x) => x.mac === mac);
  if (!d) return fail("DoesNotExist");
  if (!d.paired) return btPair(mac);
  if (pairing) return fail("InProgress");
  stopScan();
  return connectPaired(bz.path, d);
}

export async function btDisconnect(mac) {
  const r = await call(devPath(adapterPath, mac), DEV, "Disconnect", [], 10);
  return r.ok || /NotConnected|not connected/i.test(failText(r)) ? { ok: true } : { ok: false, error: "Couldn't disconnect the device.", detail: failText(r) };
}

export async function btForget(mac) {
  if (pairing && pairing.mac === mac && pairing.send) pairing.send("cancel");
  const r = await call(adapterPath, ADAPTER, "RemoveDevice", ["o", devPath(adapterPath, mac)], 10);
  const gone = r.ok || /DoesNotExist|Does Not Exist|UnknownObject/i.test(failText(r));
  if (gone && settings.btTypes && settings.btTypes[mac]) { delete settings.btTypes[mac]; saveSettings(); }
  gattReadAt.delete(mac);
  return gone ? { ok: true } : { ok: false, error: "Couldn't forget the device.", detail: failText(r) };
}

// name "": back to the device's own name (BlueZ resets the alias).
export async function btRename(mac, name) {
  const n = String(name ?? "").replace(/[\x00-\x1f]/g, "").trim().slice(0, 64);
  const r = await setProp(devPath(adapterPath, mac), DEV, "Alias", "s", n);
  return r.ok ? { ok: true, name: n } : { ok: false, error: "Couldn't rename the device.", detail: failText(r) };
}

// type: one of BT_TYPES, or "auto" for what the device says it is.
export function btSetType(mac, type) {
  if (type !== "auto" && !BT_TYPES.includes(type)) return { ok: false, error: "bad type" };
  const t = { ...(settings.btTypes || {}) };
  if (type === "auto") delete t[mac]; else t[mac] = type;
  settings.btTypes = t;
  saveSettings();
  return { ok: true };
}

// Connect automatically (BlueZ's Trusted): a trusted device is let back in without a prompt nobody can answer.
export async function btTrust(mac, on) {
  const r = await setProp(devPath(adapterPath, mac), DEV, "Trusted", "b", !!on);
  return r.ok ? { ok: true } : { ok: false, error: "Couldn't change it.", detail: failText(r) };
}

export async function btPower(on) {
  if (!on) stopScan();
  const r = await setProp(adapterPath, ADAPTER, "Powered", "b", !!on);
  if (r.ok) return { ok: true };
  const text = failText(r);
  // no adapter object yet (bluetoothd starting) or an older BlueZ: the old route
  const b = await run("bluetoothctl", ["power", on ? "on" : "off"]);
  return b.ok ? { ok: true } : { ok: false, error: /rfkill|blocked/i.test(text + b.out) ? btError("", "rfkill") : `Couldn't turn Bluetooth ${on ? "on" : "off"}.`, detail: text };
}
