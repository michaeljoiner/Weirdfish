// The APN NetworkManager picks with gsm.auto-config (cellular, 2026-11-26; docs/MODEM.md "APN coverage"). NetworkManager
// fills the "mobile" connection's APN at connect time from mobile-broadband-provider-info; this module answers the same
// question ahead of time so Settings can say which APN that will be, and so it can be checked for any carrier without
// a SIM. It is a port of NetworkManager's own parser (src/core/devices/wwan/nm-service-providers.c, main, 2026-11-26),
// quirks included, so the answer is NetworkManager's and not a better guess:
//   - the first <apn value=...> with <usage type="internet"/> in the first <gsm> block that lists the MCC+MNC wins;
//   - the match is reset at every element that opens inside <provider> (<name>, <gsm>, <cdma>), so it only holds
//     inside one provider's <gsm>;
//   - an <apn> before the matching <network-id> in the same <gsm> block is skipped.
// Which MCC+MNC NetworkManager asks with: the network the modem is registered on (mm_modem_3gpp_get_operator_code in
// nm-modem-broadband.c), not the SIM's home operator. findGsmApn() is kept to show what NetworkManager would have
// done; the phone uses auto() below instead.

import fs from "node:fs";

export const DB = "/usr/share/mobile-broadband-provider-info/serviceproviders.xml";

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unent = (s) => String(s).replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => (e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e] ?? m));
function attrs(s) {
  const a = {};
  for (const m of String(s).matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g)) a[m[1]] = unent(m[3] ?? m[4]);
  return a;
}

// findGsmApn(xml, "310260") -> {apn, username, password, auth, provider} or null. provider is the <name> of the provider
// the APN came from (for display; NetworkManager does not use it).
export function findGsmApn(xml, mccmnc) {
  const want = String(mccmnc || "");
  if (!/^\d{5,6}$/.test(want)) return null;
  const src = String(xml).replace(/<!--[\s\S]*?-->/g, "").replace(/<\?[\s\S]*?\?>/g, "").replace(/<!DOCTYPE[^>]*>/gi, "");
  let state = "top", matched = false, internet = false, cur = null, text = null, provName = null, nameOpen = false;
  const fresh = () => ({ apn: null, username: null, password: null, auth: null });
  const re = /<(\/?)([A-Za-z][\w:-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  const start = (name, a) => {
    text = null;
    if (state === "top") { if (name === "country") state = "country"; }
    else if (state === "country") { if (name === "provider") { state = "provider"; provName = null; } }
    else if (state === "provider") {
      matched = false;                                         // NetworkManager: reset at every start inside <provider>
      if (name === "gsm") state = "gsm";
      else if (name === "cdma") state = "cdma";
      else if (name === "name" && provName == null) nameOpen = true;
    } else if (state === "gsm") {
      if (name === "network-id") { if (a.mcc && a.mnc && a.mcc + a.mnc === want) matched = true; }
      else if (name === "apn") {
        internet = false; cur = fresh();
        if (a.value !== undefined) { state = "apn"; cur.apn = a.value.trim(); }
      }
    } else if (state === "apn") {
      if (name === "usage" && a.type === "internet") internet = true;
      else if (name === "authentication" && a.method !== undefined) cur.auth = a.method.trim();
    }
  };
  const end = (name) => {
    if (state === "country") { if (name === "country") state = "top"; }
    else if (state === "provider") { if (name === "provider") state = "country"; if (name === "name") nameOpen = false; }
    else if (state === "gsm") { if (name === "gsm") state = "provider"; }
    else if (state === "cdma") { if (name === "cdma") state = "provider"; }
    else if (state === "apn") {
      if (name === "username") cur.username = text;
      else if (name === "password") cur.password = text;
      else if (name === "apn") {
        if (matched && internet) return { ...cur, provider: provName };
        state = "gsm";
      }
    }
    text = null;
    return null;
  };
  while ((m = re.exec(src))) {
    if (m[5] !== undefined) {
      const t = unent(m[5]);
      if (nameOpen && provName == null && t.trim()) provName = t.trim();
      if (t.trim()) text = t;
      continue;
    }
    const [, close, name, rest, self] = m;
    if (close) { const r = end(name); if (r) return r; continue; }
    start(name, attrs(rest));
    if (self) { const r = end(name); if (r) return r; }
  }
  return null;
}

// ---- the phone's own choice ---------------------------------------------------------------------------------------
// NetworkManager's pick is wrong in ways that matter (checked against the phone's database 20261111, 2026-11-26):
//   - Vodafone UK (234-15) gets uk.lebara.mobi: Lebara, an MVNO, is listed first under Vodafone's network id;
//   - Verizon (311-480) gets vzwims, the IMS APN, which is listed before vzwinternet;
//   - abroad it asks with the visited network's id, so a roaming SIM gets the visited network's APN;
//   - a network that is not in the database (most MVNOs with their own MCC+MNC) fails to connect ("APN not found")
//     where an empty APN would have taken the network's default.
// So "Automatic" in Settings is decided here and written to the connection as an explicit APN (cellular.mjs applyAuto):
//   1. the SIM's home MCC+MNC (from the IMSI) first, then the registered network's;
//   2. among the providers that list it: the one whose name matches the SIM's service provider name (SPN), then the
//      database's primary="true", then the one named like the network, then one not marked primary="false", then the first;
//   3. in that provider: the first APN marked internet that is not an IMS APN, else the first unmarked one (AT&T's own
//      entry marks none);
//   4. nothing found: an empty APN, which asks the network for the subscription's default (works on LTE and 5G).

// Every provider whose <gsm> lists the network, in file order: {provider, primary: true|false|null, apns: [{apn,
// usage: [...], username, password, auth}]}.
export function providersFor(xml, mccmnc) {
  const want = String(mccmnc || "");
  if (!/^\d{5,6}$/.test(want)) return [];
  const src = String(xml).replace(/<!--[\s\S]*?-->/g, "");
  const out = [];
  for (const pm of src.matchAll(/<provider\b([^>]*)>([\s\S]*?)<\/provider>/g)) {
    const gsm = /<gsm>([\s\S]*?)<\/gsm>/.exec(pm[2]);
    if (!gsm) continue;
    const ids = [...gsm[1].matchAll(/<network-id\b([^>]*?)\/?>/g)].map((m) => attrs(m[1])).map((a) => (a.mcc || "") + (a.mnc || ""));
    if (!ids.includes(want)) continue;
    const pa = attrs(pm[1]);
    const name = /<name\b[^>]*>([^<]*)<\/name>/.exec(pm[2]);
    const apns = [];
    for (const am of gsm[1].matchAll(/<apn\b([^>]*?)(\/>|>([\s\S]*?)<\/apn>)/g)) {
      const a = attrs(am[1]), body = am[3] || "";
      if (a.value === undefined) continue;
      const tag = (t) => { const m = new RegExp("<" + t + "\\b[^>]*>([^<]*)</" + t + ">").exec(body); return m ? unent(m[1]) : null; };
      const auth = /<authentication\b([^>]*?)\/?>/.exec(body);
      apns.push({ apn: a.value.trim(), usage: [...body.matchAll(/<usage\b([^>]*?)\/?>/g)].map((u) => attrs(u[1]).type).filter(Boolean),
        username: tag("username"), password: tag("password"), auth: auth ? attrs(auth[1]).method || null : null });
    }
    out.push({ provider: name ? unent(name[1]).trim() : "", primary: pa.primary === "true" ? true : pa.primary === "false" ? false : null, apns });
  }
  return out;
}

const norm = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");
// "Vodafone UK" and "Vodafone" match, "T-Mobile" and "T-Mobile (Telekom)" match; anything under 3 letters never does.
export function sameName(a, b) {
  const x = norm(a), y = norm(b);
  if (x.length < 3 || y.length < 3) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}
const IMS = /(^|[.\-_])ims($|[.\-_])|^vzwims$|^ims/i;
function apnOf(p) {
  const usable = p.apns.filter((a) => a.apn !== undefined);
  return usable.find((a) => a.usage.includes("internet") && !IMS.test(a.apn))
    || usable.find((a) => !a.usage.length && !IMS.test(a.apn)) || null;
}
// pick(providers, {spn, network}) -> {provider, apn entry, why} or null.
export function pick(providers, { spn = null, network = null } = {}) {
  const ok = providers.map((p) => ({ p, a: apnOf(p) })).filter((x) => x.a);
  if (!ok.length) return null;
  const by = (why, f) => { const x = ok.find(f); return x ? { provider: x.p.provider, ...x.a, why } : null; };
  return (spn && by("spn", (x) => sameName(x.p.provider, spn)))
    || by("primary", (x) => x.p.primary === true)
    || (network && by("network-name", (x) => sameName(x.p.provider, network)))
    || by("host", (x) => x.p.primary !== false)
    || by("first", () => true);
}

// The installed database, read once and kept (about 1 MB; only read when a SIM is in and asked about).
let cache = null;
const answers = new Map();
const db = (file) => { if (cache === null) { try { cache = fs.readFileSync(file, "utf8"); } catch { cache = ""; } } return cache; };
export function lookup(mccmnc, file = DB) {
  const k = String(mccmnc || "");
  if (answers.has(k)) return answers.get(k);
  const r = db(file) ? findGsmApn(cache, k) : null;
  answers.set(k, r);
  return r;
}
// The automatic APN for a SIM: {apn, username, password, auth, provider, by: "sim"|"network"|"default", why,
// nm: NetworkManager's own pick for the network or null}. simId and netId are MCC+MNC strings; spn and network names.
export function auto({ simId = null, spn = null, netId = null, network = null } = {}, file = DB) {
  const xml = db(file);
  const nm = netId && xml ? findGsmApn(xml, netId) : null;
  for (const [id, by] of [[simId, "sim"], [netId, "network"]]) {
    if (!id || !xml || (by === "network" && id === simId)) continue;
    const r = pick(providersFor(xml, id), { spn, network });
    if (r) return { apn: r.apn, username: r.username || null, password: r.password || null, auth: r.auth || null, provider: r.provider || null, by, why: r.why, nm: nm ? nm.apn : null };
  }
  return { apn: "", username: null, password: null, auth: null, provider: null, by: "default", why: "none", nm: nm ? nm.apn : null };
}
export function _reset() { cache = null; answers.clear(); }
