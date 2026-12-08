// A fake modem for the UI (cellular, 2026-11-26; docs/MODEM.md "Fake modem"). This phone has no SIM, so every screen past
// "No SIM card" (a locked SIM, bars, the operator, an incoming call, a text arriving) could only be checked with stubs in
// unit tests. With the fake on, shell/cellular.mjs and the Messages modem provider (shell/messages.mjs) get their
// mmcli, gdbus and PIN answers from here instead of ModemManager, and run their real code paths: the call framework
// rings, Messages stores the text, the status bars draw bars, Settings shows the SIM.
//
// What it does NOT fake: NetworkManager (nmcli goes to the real one; with the fake SIM "ready" the automatic APN is written to
// the real "mobile" connection and put back when the fake goes off) and the radio. Nothing reaches the real modem.
// Off unless $XDG_RUNTIME_DIR/phone-fake-modem exists (bin/phone-fake-modem creates it; gone at reboot). Every
// state it sends carries `fake: true`, and Settings says so, so a screenshot of it is never mistaken for a SIM.
//
// The modem is /org/freedesktop/ModemManager1/Modem/900 and its objects count from 900, so they never collide with
// ModemManager's own numbers.

const MMP = "/org/freedesktop/ModemManager1";
const MODEM = MMP + "/Modem/900", SIM = MMP + "/SIM/900";

export const SCENARIOS = {
  missing: { sim: "missing" },
  pin: { sim: "pin", pinRetries: 3 },
  puk: { sim: "puk", pinRetries: 0, pukRetries: 10 },
  error: { sim: "error" },
  searching: { sim: "ready", registration: "searching" },
  ready: { sim: "ready", registration: "home" },
  roaming: { sim: "ready", registration: "roaming", operator: "Vodafone UK", operatorCode: "23415", tech: ["lte"], signal: 48 },
  weak: { sim: "ready", registration: "home", tech: ["umts"], signal: 12 },
  denied: { sim: "ready", registration: "denied" },
};

export function create(scenario = "ready") {
  const st = {
    sim: "ready", registration: "home", operator: "T-Mobile", operatorCode: "310260", simId: "310260", spn: "T-Mobile",
    tech: ["lte", "5gnr"], signal: 72, pin: "1234", pinRetries: 3, pukRetries: 10, modes: "allowed: 2g, 3g, 4g, 5g; preferred: 5g",
    ecc: ["911", "112"], calls: new Map(), sms: new Map(), next: 900, sent: [], audio: "off",
  };
  const reset = (name) => {
    const s = SCENARIOS[name];
    if (!s) return false;
    Object.assign(st, { registration: "home", operator: "T-Mobile", operatorCode: "310260", tech: ["lte", "5gnr"], signal: 72, pinRetries: 3, pukRetries: 10 }, s);
    return true;
  };
  reset(scenario);
  const ok = (out = "") => Promise.resolve({ ok: true, out: typeof out === "string" ? out : JSON.stringify(out), err: "", code: 0 });
  const no = (err) => Promise.resolve({ ok: false, out: "", err, code: 1 });
  const registered = () => st.sim === "ready" && /home|roaming/.test(st.registration);

  function modemJson() {
    const locked = st.sim === "pin" || st.sim === "puk";
    const failed = st.sim === "missing" || st.sim === "error";
    const state = failed ? "failed" : locked ? "locked" : st.registration === "searching" ? "searching"
      : st.registration === "denied" ? "enabled" : [...st.calls.values()].some((c) => c.state !== "terminated") ? "connected" : "registered";
    return { modem: {
      "dbus-path": MODEM,
      generic: {
        state, "state-failed-reason": st.sim === "missing" ? "sim-missing" : st.sim === "error" ? "sim-error" : "--",
        sim: failed ? "--" : SIM, "unlock-required": st.sim === "pin" ? "sim-pin" : st.sim === "puk" ? "sim-puk" : "--",
        "unlock-retries": ["sim-pin (" + st.pinRetries + ")", "sim-puk (" + st.pukRetries + ")"],
        "access-technologies": registered() ? st.tech : [], "signal-quality": { value: String(registered() ? st.signal : 0), recent: "yes" },
        "current-capabilities": ["gsm-umts, lte, 5gnr"], "current-modes": st.modes,
        "supported-modes": ["allowed: 2g; preferred: none", "allowed: 2g, 3g, 4g, 5g; preferred: 5g", "allowed: 2g, 3g, 4g; preferred: 4g", "allowed: 2g, 3g; preferred: 3g"],
        "own-numbers": [], "primary-sim-slot": "1", "sim-slots": [failed ? "/" : SIM], model: "fake", manufacturer: "fake",
      },
      "3gpp": { "operator-name": registered() ? st.operator : "--", "operator-code": registered() ? st.operatorCode : "--", "registration-state": st.sim === "ready" ? st.registration : "--" },
    } };
  }
  const simJson = () => ({ sim: { "dbus-path": SIM, properties: { active: "yes", "operator-code": st.sim === "ready" ? st.simId : "--",
    "operator-name": st.sim === "ready" ? st.spn : "--", "emergency-numbers": st.ecc, imsi: "--", iccid: "--", gid1: "--" } } });
  const callJson = (n) => { const c = st.calls.get(n); return { call: { "dbus-path": MMP + "/Call/" + n, properties: { state: c.state, direction: c.direction, number: c.number, "state-reason": "--", multiparty: "no", "audio-port": "--" } } }; };
  const smsJson = (n) => { const m = st.sms.get(n); return { sms: { "dbus-path": MMP + "/SMS/" + n, content: { number: m.number, text: m.text, data: "--" }, properties: { state: m.state, "pdu-type": m.state === "received" ? "deliver" : "submit", timestamp: new Date(m.at).toISOString() } } }; };
  const idOf = (s) => Number(String(s).split("/").pop());

  // A command, or null when it is not one the fake answers (nmcli and everything else go to the real program).
  function run(cmd, args = [], opts = {}) {
    const a = args.map(String);
    if (cmd === "mmcli") {
      if (a[0] === "-L") return ok({ "modem-list": [MODEM] });
      if (a[0] === "-m") {
        if (a[2] === "-J" || a.length === 2 && a[1] === "-J") return ok(modemJson());
        if (a[2] === "--voice-list-calls") return ok({ "modem.voice.call": [...st.calls.keys()].map((n) => MMP + "/Call/" + n) });
        if (a[2] === "--messaging-list-sms") return st.sim === "ready" ? ok({ "modem.messaging.sms": [...st.sms.keys()].map((n) => MMP + "/SMS/" + n) }) : no("error: modem not enabled yet");
        if (a[2]?.startsWith("--voice-create-call=number=")) {
          if (!registered()) return no("error: couldn't create call: not registered");
          const n = st.next++;
          st.calls.set(n, { state: "unknown", direction: "outgoing", number: a[2].slice(27) });
          return ok("Successfully created new call: " + MMP + "/Call/" + n);
        }
        if (a[2]?.startsWith("--voice-delete-call=")) { st.calls.delete(idOf(a[2].split("=")[1])); return ok("successfully deleted call"); }
        if (a[2]?.startsWith("--set-allowed-modes=")) {
          const allowed = a[2].split("=")[1].split("|"), pref = (a[3] || "").split("=")[1] || "none";
          if (st.sim !== "ready") return no("error: couldn't set current modes: modem not enabled");
          st.modes = "allowed: " + allowed.join(", ") + "; preferred: " + pref;
          return ok("successfully set current modes in the modem");
        }
        return no("fake modem: unknown mmcli -m command");
      }
      if (a[0] === "-i") return st.sim === "missing" ? no("error: couldn't find SIM") : ok(simJson());
      if (a[0] === "-o") {
        const n = idOf(a[1]), c = st.calls.get(n);
        if (!c) return no("error: couldn't find call");
        if (a[2] === "-J") return ok(callJson(n));
        if (a[2] === "--start") { c.state = "ringing-out"; return ok("successfully started the call"); }
        if (a[2] === "--accept") { if (c.state !== "ringing-in") return no("error: not ringing"); c.state = "active"; return ok("successfully accepted the call"); }
        if (a[2] === "--hangup") { c.state = "terminated"; return ok("successfully hung up the call"); }
        if (a[2]?.startsWith("--send-dtmf=")) { c.dtmf = (c.dtmf || "") + a[2].slice(12); return ok("successfully sent DTMF"); }
        return no("fake modem: unknown call command");
      }
      if (a[0] === "-s") { const n = idOf(a[1]); return st.sms.has(n) ? ok(smsJson(n)) : no("error: couldn't find SMS"); }
      return no("fake modem: unknown mmcli command");
    }
    if (cmd === "gdbus" && a[0] === "call") {
      const method = a[a.indexOf("--method") + 1] || "";
      if (method.endsWith("Messaging.Create")) {
        if (!registered()) return no("GDBus.Error:org.freedesktop.ModemManager1.Error.Core.WrongState: not registered");
        const arg = a[a.length - 1];
        const num = (/'number': <'((?:[^'\\]|\\.)*)'>/.exec(arg) || [])[1] || "", text = (/'text': <'((?:[^'\\]|\\.)*)'>/.exec(arg) || [])[1] || "";
        const n = st.next++;
        st.sms.set(n, { number: num, text: text.replace(/\\n/g, "\n").replace(/\\(.)/g, "$1"), state: "unknown", at: Date.now() });
        return ok("(objectpath '" + MMP + "/SMS/" + n + "',)");
      }
      if (method.endsWith("Sms.Send")) {
        const n = idOf(a[a.indexOf("--object-path") + 1]), m = st.sms.get(n);
        if (!m) return no("GDBus.Error: no such SMS");
        if (/fail/i.test(m.text)) return no("GDBus.Error:org.freedesktop.ModemManager1.Error.MessageError.NetworkTimeout: fake failure");
        m.state = "sent"; st.sent.push({ number: m.number, text: m.text });
        return ok("()");
      }
      if (method.endsWith("Messaging.Delete")) { st.sms.delete(idOf(a[a.length - 1].replace(/^objectpath\s+/, "").replace(/'/g, ""))); return ok("()"); }
      return null;
    }
    if (cmd === "python3" && a[0] === "-c" && /SendPin|SendPuk/.test(a[1] || "")) {
      let b = {};
      try { b = JSON.parse(opts.input || "{}"); } catch { /* none */ }
      if (b.puk) {
        if (st.sim !== "puk") return ok("error");
        if (b.puk === "12345678") { st.sim = "ready"; st.pin = b.pin; st.pinRetries = 3; st.pukRetries = 10; return ok("ok"); }
        st.pukRetries = Math.max(0, st.pukRetries - 1); return ok("refused");
      }
      if (st.sim !== "pin") return ok("error");
      if (b.pin === st.pin) { st.sim = "ready"; st.pinRetries = 3; return ok("ok"); }
      st.pinRetries -= 1;
      if (st.pinRetries <= 0) { st.pinRetries = 0; st.sim = "puk"; }
      return ok("refused");
    }
    return null;
  }

  // Events from bin/phone-fake-modem: {scenario} | {call: "in", number} | {call: "answer"|"busy"|"end"} | {sms: "in", from, text}
  // | {signal} | {operator, operatorCode} | {spn, simId}. Returns what changed, for the CLI.
  function event(b = {}) {
    if (b.scenario) { if (!reset(String(b.scenario))) return { ok: false, error: "scenario is one of " + Object.keys(SCENARIOS).join(", ") }; for (const c of st.calls.values()) c.state = "terminated"; }
    if (b.signal != null) st.signal = Math.max(0, Math.min(100, Number(b.signal) || 0));
    if (b.tech) st.tech = String(b.tech).split(",");
    if (b.operator) st.operator = String(b.operator).slice(0, 40);
    if (b.operatorCode) st.operatorCode = String(b.operatorCode).replace(/\D/g, "").slice(0, 6);
    if (b.spn) st.spn = String(b.spn).slice(0, 40);
    if (b.simId) st.simId = String(b.simId).replace(/\D/g, "").slice(0, 6);
    if (b.audio === "loopback" || b.audio === "off") st.audio = b.audio;      // loopback: a call switches the real ADSP voice path on, in loopback
    if (b.call === "in") {
      if (!registered()) return { ok: false, error: "the fake SIM is not on a network" };
      const n = st.next++;
      const waiting = [...st.calls.values()].some((c) => c.state === "active");
      st.calls.set(n, { state: waiting ? "waiting" : "ringing-in", direction: "incoming", number: String(b.number || "+15550102020").replace(/[^\d+]/g, "").slice(0, 20) });
    }
    const live = [...st.calls.values()].filter((c) => c.state !== "terminated");
    if (b.call === "answer") { const c = live.find((x) => x.state === "ringing-out"); if (!c) return { ok: false, error: "no outgoing call to answer" }; c.state = "active"; }
    if (b.call === "end" || b.call === "busy") { if (!live.length) return { ok: false, error: "no call" }; for (const c of live) c.state = "terminated"; }
    if (b.sms === "in") {
      if (!registered()) return { ok: false, error: "the fake SIM is not on a network" };
      const n = st.next++;
      st.sms.set(n, { number: String(b.from || "+15550102020").slice(0, 20), text: String(b.text || "Test text from the fake modem").slice(0, 1000), state: "received", at: Date.now() });
    }
    return { ok: true, ...view() };
  }
  // A short, safe summary (no fake secrets beyond the test PIN, which is printed by the CLI anyway).
  function view() {
    return { sim: st.sim, registration: st.registration, operator: st.operator, signal: st.signal, tech: st.tech.join(","), audio: st.audio,
      calls: [...st.calls.entries()].map(([n, c]) => ({ id: n, state: c.state, direction: c.direction, number: c.number, dtmf: c.dtmf || "" })),
      sent: st.sent.slice(-5) };
  }
  return { run, event, view, state: st };
}
