// Settings > Cellular (modem2 lane, 2026-11-18; server shell/cellular.mjs, docs/MODEM.md). The SIM, mobile
// data, data roaming, the preferred network type, the APN and SIM PIN entry. Called once by settings.js with its
// builders. No SIM in this phone yet: every state past "No SIM card" is built from ModemManager's documented answers
// and checked with a fake server, not with a card.

import { choiceRow } from "./choice.js";
import { secretBox } from "./pwfield.js";

const CSS = `
.mob-note { padding: calc(12px * var(--u)) calc(16px * var(--u)); color: var(--text-dim); line-height: 1.45; font-size: calc(13.5px * var(--t)); }
.mob-note b { color: var(--text); font-weight: 600; }
.mob-field { display: flex; flex-direction: column; gap: 6px; padding: calc(10px * var(--u)) calc(16px * var(--u)); border-top: 1px solid var(--border); }
.mob-field:first-child { border-top: 0; }
.mob-field > span { font-size: calc(13.5px * var(--t)); color: var(--text-dim); }
.mob-field .st-input { flex: none; width: 100%; box-sizing: border-box; padding: 0 calc(12px * var(--u)); }
.mob-field select.st-input { height: 44px; }
.mob-btns { display: flex; gap: 10px; padding: calc(12px * var(--u)) calc(16px * var(--u)); }
.mob-btns .st-btn { flex: 1; height: 46px; }
`;
const TYPES = [["5g", "5G (recommended)"], ["4g", "4G"], ["3g", "3G"], ["2g", "2G"]];
const IPTYPES = [["ipv4v6", "IPv4 and IPv6 (default)"], ["ipv4", "IPv4 only"], ["ipv6", "IPv6 only"]];
const AUTHS = [["auto", "Automatic (PAP or CHAP)"], ["pap", "PAP"], ["chap", "CHAP"]];
const SIM_TEXT = { missing: "No SIM card", pin: "Locked (PIN)", puk: "Locked (PUK)", error: "SIM card error", ready: "Ready", unknown: "Starting", none: "Starting" };

export function summaryText(c) {
  if (!c || !c.cellular) return "";
  const m = c.cellular;
  if (m.radio === false) return "Off";
  if (m.simState === "missing") return "No SIM";
  if (m.simState === "pin" || m.simState === "puk") return "SIM locked";
  return m.operator || (m.on ? "Searching" : "");
}

export function mobilePage(h) {
  const { makePage, group, cards, row, btn, toggle, el, api, toast, haptic, sums } = h;
  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.append(style);
  const p = makePage("mobile", "Cellular", load);
  group("mobMain", "", p.body);
  group("mobSim", "SIM", p.body);
  group("mobData", "Mobile data", p.body);
  group("mobNet", "Network", p.body);
  group("mobNote", "", p.body);
  let st = null, editApn = false;

  const post = async (path, body) => {
    let r;
    try { r = await api(path, body); } catch (e) { r = { ok: false, error: String(e.message || e) }; }
    if (r && r.state) { st = r.state; render(); }
    return r;
  };
  const input = (attrs) => { const i = el("input", "st-input"); for (const [k, v] of Object.entries(attrs)) i.setAttribute(k, v); return i; };
  // A password, PIN or PUK field gets the eye (pwfield.js, #66).
  const field = (label, control) => {
    const f = el("div", "mob-field");
    const secret = control.type === "password" ? secretBox(control, { what: label === "Password" ? "password" : label.replace(/^New /, "") }).box : null;
    f.append(el("span", "", label), secret || control);
    return f;
  };

  function render() {
    for (const k of ["mobMain", "mobSim", "mobData", "mobNet", "mobNote"]) { cards[k].textContent = ""; cards[k].parentElement.hidden = false; }
    if (sums.mobile) sums.mobile.textContent = summaryText({ cellular: { radio: st.radio, simState: st.sim, operator: st.operator, on: st.modem } });
    const main = cards.mobMain;
    if (st.fake) main.append(el("div", "mob-note", "Test mode: a fake modem is answering (phone-fake-modem). There is no real SIM; nothing here reaches a network."));
    main.append(row("Cellular", toggle(st.radio !== false, (on) => post("/api/cellular/radio", { on })),
      st.radio === false ? "Off: no calls, texts or mobile data" : st.sim === "missing" ? "No SIM card" : st.sim === "pin" || st.sim === "puk" ? "SIM locked: unlock it below" : st.operator ? st.operator + (st.tech ? ", " + st.tech : "") : "Searching for a network"));

    const sim = cards.mobSim;
    sim.append(row("SIM card", SIM_TEXT[st.sim] || st.sim));
    if (st.sim === "missing") {
      sim.append(el("div", "mob-note", "Put a nano-SIM in the tray's first slot. The phone looks for it by itself; if nothing shows within a minute, restart the phone."));
    } else if (st.sim === "pin" || st.sim === "puk") {
      const puk = st.sim === "puk";
      const left = st.retries && st.retries[puk ? "sim-puk" : "sim-pin"];
      if (left != null) sim.append(row(puk ? "PUK tries left" : "PIN tries left", String(left)));
      const pukIn = puk ? input({ type: "password", inputmode: "numeric", maxlength: "8", autocomplete: "off", placeholder: "PUK from the SIM's card" }) : null;
      const pinIn = input({ type: "password", inputmode: "numeric", maxlength: "8", autocomplete: "off", placeholder: puk ? "New PIN" : "SIM PIN" });
      if (pukIn) sim.append(field("PUK", pukIn));
      sim.append(field(puk ? "New PIN" : "PIN", pinIn));
      const bar = el("div", "mob-btns");
      bar.append(btn("Unlock", "primary", async () => {
        const r = await post("/api/cellular/pin", puk ? { puk: pukIn.value, pin: pinIn.value } : { pin: pinIn.value });
        pinIn.value = ""; if (pukIn) pukIn.value = "";
        if (r.ok) { haptic("success"); toast("SIM unlocked"); }
        else { haptic("error"); toast(r.code === "last-try" ? "One try left: enter it in the Terminal with care, or use the PUK" : r.error || "Not unlocked"); }
      }));
      sim.append(bar);
    }

    // The connection settings (data, roaming, metered, IP type, APN) belong to NetworkManager's "mobile" connection, not
    // to the card, so they show and save with no SIM too; they apply when one goes in. The network type needs the modem.
    const ready = st.sim === "ready";
    const shown = st.sim !== "unknown";
    cards.mobData.parentElement.hidden = !shown;
    cards.mobNet.parentElement.hidden = !shown;
    if (shown) {
      const d = st.data || {};
      const dc = cards.mobData;
      dc.append(row("Mobile data", toggle(d.enabled !== false, (on) => post("/api/cellular/data", { on })), d.connected ? "Connected" + (d.ip6 && !d.ip4 ? " (IPv6)" : "") : ready ? "Not connected" : "Starts when a SIM is in"));
      dc.append(row("Data roaming", toggle(!!d.roaming, (on) => post("/api/cellular/roaming", { on })), "Use mobile data on other networks. Roaming can cost extra"));
      dc.append(row("Metered connection", toggle(d.metered !== false, (on) => post("/api/cellular/metered", { on })), "Apps and updates hold back large downloads"));
      dc.append(choiceRow({ label: "IP type", items: IPTYPES, cur: d.ipType || "ipv4v6", title: "IP type", haptic,
        onPick: async (v) => { const r = await post("/api/cellular/iptype", { type: v }); if (!r.ok) toast(r.error || "Not saved"); } }));
      if (!editApn) {
        // Automatic: the phone's choice for this SIM (shell/apndb.mjs: the SIM's home network and name), else the carrier list.
        const ap = d.autoPick;
        const autoText = ap ? "Automatic: " + (ap.apn ? ap.apn + (ap.provider ? " (" + ap.provider + ")" : "") : "the network's default") : "Automatic" + (d.apn ? ": " + d.apn : " (from the carrier list)");
        dc.append(row("Access point (APN)", btn("Edit", "", () => { editApn = true; render(); }), d.autoApn ? autoText : (d.apn || "Not set") + (d.auth && d.auth !== "auto" ? ", " + d.auth.toUpperCase() : "")));
      } else {
        const apn = input({ type: "text", maxlength: "63", autocapitalize: "off", autocomplete: "off", spellcheck: "false", placeholder: "e.g. fast.t-mobile.com" });
        apn.value = d.autoApn ? "" : d.apn || "";
        const user = input({ type: "text", maxlength: "64", autocapitalize: "off", autocomplete: "off", placeholder: "Usually empty" });
        user.value = d.autoApn ? "" : d.user || "";
        const pw = input({ type: "password", maxlength: "64", autocomplete: "off", placeholder: d.hasPassword && !d.autoApn ? "Saved: leave empty to keep it" : "Usually empty" });
        const auth = el("select", "st-input");
        for (const [v, t] of AUTHS) { const o = el("option", "", t); o.value = v; auth.append(o); }
        auth.value = d.auth || "auto";
        const m = d.mms || {};
        const mmsc = input({ type: "text", maxlength: "200", autocapitalize: "off", autocomplete: "off", spellcheck: "false", placeholder: "http://mms.example.com/mms" });
        const proxy = input({ type: "text", maxlength: "100", autocapitalize: "off", autocomplete: "off", spellcheck: "false", placeholder: "MMS proxy, usually empty" });
        const port = input({ type: "text", inputmode: "numeric", maxlength: "5", autocomplete: "off", placeholder: "MMS port, usually empty" });
        mmsc.value = m.mmsc || ""; proxy.value = m.proxy || ""; port.value = m.port || "";
        dc.append(field("APN", apn), field("User name", user), field("Password", pw), field("Authentication", auth),
          field("MMS address (MMSC)", mmsc), field("MMS proxy", proxy), field("MMS port", port),
          el("div", "mob-note", "Picture messages (MMS) use the carrier's own MMS address. Fill in the MMS fields only if pictures don't send or arrive."));
        const bar = el("div", "mob-btns");
        bar.append(btn("Automatic", "", async () => { const r = await post("/api/cellular/apn", { auto: true }); editApn = !r.ok; render(); if (!r.ok) toast(r.error || "Not saved"); }),
          btn("Save", "primary", async () => { const r = await post("/api/cellular/apn", { apn: apn.value.trim(), user: user.value, ...(pw.value ? { password: pw.value } : {}), auth: auth.value, mms: { mmsc: mmsc.value, proxy: proxy.value, port: port.value } }); if (r.ok) { editApn = false; render(); toast("APN saved"); } else toast(r.error || "Not saved"); }));
        dc.append(bar);
      }
      const nc = cards.mobNet;
      if (ready) nc.append(row("Network", st.operator || "Searching"));
      if (st.tech) nc.append(row("Type", st.tech));
      if (st.signal != null) nc.append(row("Signal", st.signal + "%"));
      if (st.roaming) nc.append(row("Roaming", "Yes"));
      const types = TYPES.filter(([v]) => !st.supportedModes || !st.supportedModes.length || st.supportedModes.includes(v));
      const cur = st.modes ? (st.modes.preferred || st.modes.allowed[st.modes.allowed.length - 1] || "5g") : "5g";
      nc.append(choiceRow({ label: "Preferred network type", items: types, cur, title: "Preferred network type", haptic,
        onPick: async (v) => { const r = await post("/api/cellular/mode", { mode: v }); if (!r.ok) toast(ready ? r.error || "The modem refused it" : "The modem takes a network type once a SIM is in"); } }));
      // No "Mobile calls" switch since 2026-11-27: the Phone app always calls over the SIM (no Google Voice fallback to pick).
    }

    // Emergency calls are refused (cellular.mjs isEmergency): the one thing this page must say.
    cards.mobNote.append(el("div", "mob-note", "Emergency calls (911) aren't supported on this phone."));
  }
  async function load() {
    try { st = await api("/api/cellular"); } catch (e) { st = null; }
    if (!st || st.ok === false) {
      for (const k of ["mobSim", "mobData", "mobNet", "mobNote"]) cards[k].parentElement.hidden = true;
      cards.mobMain.textContent = ""; cards.mobMain.append(row("Cellular is not available", "", "ModemManager is not running (phone-cellular.service)"));
      return;
    }
    render();
  }
  return { load };
}
