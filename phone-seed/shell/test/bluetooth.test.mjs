// Board #304: Settings > Bluetooth's server side (shell/bluetooth.mjs). What a device is and whether the list shows
// it, BlueZ errors in plain words, and the pairing flow against fake busctl, python3 (btpair.py's events) and pactl on
// PATH: the passkey reaches GET /api/bluetooth, the owner's answer reaches the agent, a failed pairing takes Trusted
// back, the adapter stays bondable, and connecting a paired device never pairs again.
// node --test shell/test/bluetooth.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bt-"));
const BIN = path.join(TMP, "home", ".local", "bin"), LOG = path.join(TMP, "log"), OBJ = path.join(TMP, "objects.json");
fs.mkdirSync(BIN, { recursive: true });
const sh = (name, body) => fs.writeFileSync(path.join(BIN, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
sh("busctl", `echo "busctl $*" >> "${LOG}"
case "$*" in
  *GetManagedObjects*) cat "${OBJ}";;
  *" Connect"*) if [ -f "${TMP}/fail-connect" ]; then echo "Call failed: $(cat "${TMP}/fail-connect")" >&2; exit 1; fi;;
esac`);
sh("python3", `echo "python3 $*" >> "${LOG}"
if [ "$2" = "--listen" ]; then echo '{"ev":"listening"}'; echo '{"ev":"confirm","mac":"00:11:22:33:44:09","passkey":"111222"}'; read a; echo "listen $a" >> "${LOG}"; sleep 0.2; exit 0; fi
echo '{"ev":"start"}'
case "$(cat "${TMP}/agent" 2>/dev/null)" in
  confirm) echo '{"ev":"confirm","passkey":"012345"}'; read a; echo "answer $a" >> "${LOG}"
    if [ "$a" = yes ]; then echo '{"ev":"paired"}'; else echo '{"ev":"error","code":"AuthenticationRejected","text":"refused"}'; exit 1; fi;;
  pin) echo '{"ev":"ask","kind":"pin"}'; read a; echo "answer $a" >> "${LOG}"; echo '{"ev":"paired"}';;
  show) echo '{"ev":"show","passkey":"654321","entered":2}'; sleep 0.4; echo '{"ev":"paired"}';;
  *) echo '{"ev":"paired"}';;
esac`);
sh("pactl", `case "$*" in "list short sinks") printf '1\\tbluez_output.00_11_22_33_44_03.1\\tx\\n';; get-default-sink) echo speakers;; *) echo "pactl $*" >> "${LOG}";; esac`);
sh("bluetoothctl", `echo "bluetoothctl $*" >> "${LOG}"`);
process.env.HOME = path.join(TMP, "home"); process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });

const P = (type, data) => ({ type, data });
const dev = (mac, o = {}) => ({
  ["/org/bluez/hci0/dev_" + mac.replace(/:/g, "_")]: {
    "org.bluez.Device1": Object.fromEntries(Object.entries({ Address: P("s", mac), Alias: P("s", o.name ?? mac.replace(/:/g, "-")), ...(o.name ? { Name: P("s", o.name) } : {}),
      Paired: P("b", !!o.paired), Trusted: P("b", !!o.trusted), Connected: P("b", !!o.connected), ...(o.icon ? { Icon: P("s", o.icon) } : {}),
      ...(o.cls != null ? { Class: P("u", o.cls) } : {}), ...(o.appearance != null ? { Appearance: P("q", o.appearance) } : {}),
      UUIDs: P("as", o.uuids || []), ...(o.mfr ? { ManufacturerData: P("a{qv}", o.mfr) } : {}) })),
    ...(o.battery != null ? { "org.bluez.Battery1": { Percentage: P("y", o.battery) } } : {}),
  },
});
const HEADSET = "00:11:22:33:44:03", PAD = "00:11:22:33:44:04", KEYS = "00:11:22:33:44:05";
const objects = (extra = {}) => ({
  "/org/bluez/hci0": { "org.bluez.Adapter1": { Powered: P("b", true), Discovering: P("b", false) } },
  ...dev(HEADSET, { name: "Buds", paired: true, trusted: true, icon: "audio-headset", cls: 0x240404, battery: 70, uuids: ["0000110b-0000-1000-8000-00805f9b34fb", "0000111e-0000-1000-8000-00805f9b34fb"] }),
  ...dev(PAD, { cls: 0x002508 }),                                        // a classic pad whose name has not arrived (#46)
  ...dev(KEYS, { name: "K380", appearance: 961, uuids: ["00001812-0000-1000-8000-00805f9b34fb"] }),
  ...dev("00:11:22:33:44:06", { mfr: { 76: P("ay", [1]) } }),            // an Apple beacon: never listed
  ...dev("00:11:22:33:44:07", {}),                                       // a nameless LE device: never listed
  ...extra,
});
const put = (o) => fs.writeFileSync(OBJ, JSON.stringify({ type: "a{oa{sa{sv}}}", data: [o] }));
const log = () => { try { return fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean); } catch { return []; } };
const reset = () => { try { fs.unlinkSync(LOG); } catch { /* none */ } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
put(objects());
const B = await import("../bluetooth.mjs");
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } setTimeout(() => process.exit(), 100); });   // the imported modules (and the agent's fake listener) keep handles open

test("the list: types, names, what is hidden", async () => {
  const b = await B.bluetooth();
  assert.equal(b.powered, true);
  assert.deepEqual(b.devices.map((d) => d.mac), [HEADSET, KEYS, PAD]);                 // paired, named, then nameless
  const [h, k, p] = b.devices;
  assert.deepEqual([h.type, h.kind, h.battery, h.le, h.profiles], ["headphones", "audio", 70, false, ["audio", "calls"]]);
  assert.deepEqual([k.type, k.kind, k.le, k.profiles], ["keyboard", "keyboard", true, ["input"]]);
  assert.deepEqual([p.type, p.name, p.unnamed], ["controller", "Controller 44:04", true]);
  for (const key of ["named", "classic", "icon", "beacon", "gatt"]) assert.equal(key in h, false, key);
  assert.equal(b.pairing, null);
});

test("btType", () => {
  assert.equal(B.btType("", "Xbox Wireless Controller"), "controller");
  assert.equal(B.btType("audio-card", "JBL Flip"), "speaker");
  assert.equal(B.btType("", "", 0x200420), "car");
  assert.equal(B.btType("", "", null, 962), "mouse");
  assert.equal(B.btType("", "", null, 0x0941), "headphones");
  assert.equal(B.btKind("audio-headphones", ""), "audio");
  assert.equal(B.btType("", "thing"), "other");
});

test("errors in plain words", () => {
  assert.match(B.btError("AuthenticationFailed", ""), /Pairing failed/);
  assert.match(B.btError("", "br-connection-page-timeout"), /switched on and close by/);
  assert.match(B.btError("", "br-connection-key-missing"), /forgotten this phone/);
  assert.match(B.btError("AuthenticationCanceled", ""), /cancelled/);
  assert.match(B.btError("DoesNotExist", ""), /no longer in range/);
  assert.equal(B.btError("", "something new"), "Couldn't connect to the device.");
});

test("pairing with a number to confirm", async () => {
  reset(); fs.writeFileSync(path.join(TMP, "agent"), "confirm");
  const done = B.btPair(KEYS);
  let p = null;
  for (let i = 0; i < 40 && !(p && p.step === "confirm"); i++) { await sleep(50); p = (await B.bluetooth()).pairing; }
  assert.deepEqual([p.mac, p.name, p.step, p.passkey], [KEYS, "K380", "confirm", "012345"]);
  assert.equal(B.btScan(10).skipped, true);                    // no inquiry during a pairing
  assert.equal((await B.btPair(PAD)).ok, false);               // one at a time
  assert.deepEqual(B.btAnswer({ mac: KEYS, accept: true }), { ok: true });
  const r = await done;
  assert.deepEqual([r.ok, r.paired, r.connected], [true, true, true]);
  const l = log().filter((x) => !x.includes("GetManagedObjects"));
  const at = (re) => l.findIndex((x) => re.test(x));
  assert.ok(at(/Pairable b true/) >= 0 && at(/Pairable b true/) < at(/^python3 .*btpair\.py 00:11:22:33:44:05/), l.join("\n"));
  assert.ok(at(/answer yes/) < at(/Device1 Connect/) && !l.some((x) => /Pairable b false/.test(x)), l.join("\n"));
  assert.ok(at(/dev_00_11_22_33_44_05 org\.bluez\.Device1 Trusted b true/) >= 0);
  assert.equal((await B.bluetooth()).pairing, null);
});

test("a refused pairing takes Trusted back", async () => {
  reset(); fs.writeFileSync(path.join(TMP, "agent"), "confirm");
  const done = B.btPair(KEYS);
  for (let i = 0; i < 40; i++) { await sleep(50); const p = (await B.bluetooth()).pairing; if (p && p.step === "confirm") break; }
  B.btAnswer({ accept: false });
  const r = await done;
  assert.equal(r.ok, false);
  assert.match(r.error, /refused to pair/);
  const l = log();
  assert.ok(l.some((x) => /Device1 Trusted b false/.test(x)), l.join("\n"));
  assert.ok(!l.some((x) => /Device1 Connect/.test(x)));
});

test("a code typed here, and 0000 by itself for an old pad", async () => {
  reset(); fs.writeFileSync(path.join(TMP, "agent"), "pin");
  const done = B.btPair(KEYS);
  let p = null;
  for (let i = 0; i < 40 && !(p && p.step === "ask"); i++) { await sleep(50); p = (await B.bluetooth()).pairing; }
  assert.equal(p.ask, "pin");
  assert.equal(B.btAnswer({ code: "has space" }).ok, false);
  assert.equal(B.btAnswer({ code: "4321" }).ok, true);
  assert.equal((await done).ok, true);
  assert.ok(log().includes("answer code 4321"));
  reset();
  assert.equal((await B.btPair(PAD)).ok, true);
  assert.ok(log().includes("answer code 0000"));
});

test("connecting a paired headset: no pairing, the sound goes to it, a failure in plain words", async () => {
  reset();
  const r = await B.btConnect(HEADSET);
  assert.deepEqual(r, { ok: true, connected: true, audio: true });
  let l = log();
  assert.ok(!l.some((x) => /python3|Pairable|Trusted/.test(x)), l.join("\n"));
  assert.ok(l.includes("pactl set-default-sink bluez_output.00_11_22_33_44_03.1"));
  fs.writeFileSync(path.join(TMP, "fail-connect"), "br-connection-page-timeout");
  const f = await B.btConnect(HEADSET);
  fs.unlinkSync(path.join(TMP, "fail-connect"));
  assert.equal(f.ok, false);
  assert.match(f.error, /switched on and close by/);
  assert.equal((await B.btConnect("00:11:22:33:44:99")).code, "DoesNotExist");
});

test("rename, type, forget", async () => {
  reset();
  assert.deepEqual(await B.btRename(HEADSET, "  My Buds \n"), { ok: true, name: "My Buds" });
  assert.ok(log().some((x) => x.endsWith("org.bluez.Device1 Alias s My Buds")));
  assert.equal(B.btSetType(HEADSET, "nonsense").ok, false);
  assert.equal(B.btSetType(HEADSET, "speaker").ok, true);
  let h = (await B.bluetooth()).devices.find((d) => d.mac === HEADSET);
  assert.deepEqual([h.type, h.kind, h.typeSet], ["speaker", "audio", true]);
  assert.equal((await B.btForget(HEADSET)).ok, true);
  assert.ok(log().some((x) => /Adapter1 RemoveDevice o \/org\/bluez\/hci0\/dev_00_11_22_33_44_03/.test(x)));
  h = (await B.bluetooth()).devices.find((d) => d.mac === HEADSET);
  assert.deepEqual([h.type, h.typeSet], ["headphones", false]);          // the owner's type went with the device
});

test("a pairing the other device starts waits for the owner and can be refused", async () => {
  reset();
  B.startAgent();
  let p = null;
  for (let i = 0; i < 40 && !(p && p.step === "confirm"); i++) { await sleep(50); p = (await B.bluetooth()).pairing; }
  assert.deepEqual([p.mac, p.step, p.passkey, p.incoming], ["00:11:22:33:44:09", "confirm", "111222", true]);
  assert.equal((await B.btPair(KEYS)).ok, false);              // one at a time
  assert.deepEqual(B.btAnswer({ accept: false }), { ok: true });
  await sleep(150);
  assert.equal((await B.bluetooth()).pairing, null);
  const l = log();
  assert.ok(l.includes("listen no"), l.join("\n"));
  assert.ok(!l.some((x) => /Trusted b true/.test(x)), l.join("\n"));
});
