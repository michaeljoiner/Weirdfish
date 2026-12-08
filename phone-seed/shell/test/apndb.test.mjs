// shell/apndb.mjs: the APN NetworkManager's gsm.auto-config picks (a port of nm-service-providers.c). The fixture walks
// each rule of NetworkManager's parser; the last test runs against the installed database when there is one (the phone,
// or a PC with mobile-broadband-provider-info) for carriers testers are likely to have.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { findGsmApn, lookup, providersFor, pick, auto, sameName, DB, _reset } from "../apndb.mjs";

const XML = `<?xml version="1.0"?>
<!DOCTYPE serviceproviders SYSTEM "serviceproviders.2.dtd">
<serviceproviders format="2.0">
<!-- <country code="zz"><provider><name>Comment</name><gsm><network-id mcc="999" mnc="99"/><apn value="nope"><usage type="internet"/></apn></gsm></provider></country> -->
<country code="us">
  <provider>
    <name>MMS Only &amp; Co</name>
    <gsm>
      <network-id mcc="310" mnc="111"/>
      <apn value="mms.only"><usage type="mms"/></apn>
    </gsm>
  </provider>
  <provider>
    <name>Second For 111</name>
    <gsm>
      <network-id mcc="310" mnc="111"/>
      <apn value="second.net"><usage type="internet"/></apn>
    </gsm>
  </provider>
  <provider>
    <name>Early APN</name>
    <gsm>
      <apn value="before.id"><usage type="internet"/></apn>
      <network-id mcc="310" mnc="222"/>
      <apn value="after.id">
        <usage type="mms"/>
        <usage type="internet"/>
        <authentication method="chap"/>
        <username>web</username>
        <password>p&lt;w</password>
      </apn>
    </gsm>
  </provider>
  <provider>
    <name>Three Digit MNC</name>
    <gsm>
      <network-id mcc="310" mnc="260"/>
      <network-id mcc="310" mnc="026"/>
      <apn value=" fast.example.com "><usage type="internet"/></apn>
    </gsm>
    <cdma><sid value="1"/></cdma>
  </provider>
  <provider>
    <name>No Value</name>
    <gsm>
      <network-id mcc="234" mnc="10"/>
      <apn><usage type="internet"/></apn>
    </gsm>
  </provider>
</country>
</serviceproviders>`;

test("first internet APN of the first provider that lists the network", () => {
  assert.deepEqual(findGsmApn(XML, "310111"), { apn: "second.net", username: null, password: null, auth: null, provider: "Second For 111" });
});

test("an APN above the matching network-id is skipped; username, password and auth are read", () => {
  assert.deepEqual(findGsmApn(XML, "310222"), { apn: "after.id", username: "web", password: "p<w", auth: "chap", provider: "Early APN" });
});

test("MCC+MNC is compared as written: 310-026 and 310-260 are different networks", () => {
  assert.equal(findGsmApn(XML, "310260").apn, "fast.example.com");     // trimmed, as NetworkManager does
  assert.equal(findGsmApn(XML, "310026").apn, "fast.example.com");
  assert.equal(findGsmApn(XML, "31026"), null);
});

test("no answer: unknown network, an <apn> without a value, a comment, a bad id", () => {
  assert.equal(findGsmApn(XML, "001001"), null);
  assert.equal(findGsmApn(XML, "23410"), null);
  assert.equal(findGsmApn(XML, "99999"), null);
  assert.equal(findGsmApn(XML, "31x260"), null);
  assert.equal(findGsmApn(XML, ""), null);
});

test("lookup() reads a database file once and caches answers", () => {
  const f = "/tmp/apndb-test-" + process.pid + ".xml";
  fs.writeFileSync(f, XML);
  _reset();
  assert.equal(lookup("310111", f).apn, "second.net");
  fs.writeFileSync(f, "<serviceproviders/>");
  assert.equal(lookup("310111", f).apn, "second.net");               // cached
  fs.unlinkSync(f);
  _reset();
  assert.equal(lookup("310111", "/nonexistent.xml"), null);
  _reset();
});

// The phone's own choice (pick / auto): MVNOs listed first, IMS APNs, unmarked APNs, the SIM's home network first.
const MULTI = `<serviceproviders format="2.0"><country code="gb">
  <provider><name>Lebara UK</name><gsm><network-id mcc="234" mnc="15"/><apn value="uk.lebara.mobi"><usage type="internet"/></apn></gsm></provider>
  <provider><name>Vodafone</name><gsm><network-id mcc="234" mnc="15"/><network-id mcc="234" mnc="91"/>
    <apn value="ims"><usage type="internet"/></apn><apn value="internet"><usage type="internet"/><username>web</username><password>web</password><authentication method="pap"/></apn></gsm></provider>
  <provider primary="false"><name>Tiny MVNO</name><gsm><network-id mcc="234" mnc="20"/><apn value="tiny.mvno"><usage type="internet"/></apn></gsm></provider>
  <provider><name>Three</name><gsm><network-id mcc="234" mnc="20"/><apn value="three.co.uk"><usage type="internet"/></apn></gsm></provider>
  <provider primary="true"><name>Primary Co</name><gsm><network-id mcc="234" mnc="30"/><apn value="second.listed"><usage type="internet"/></apn></gsm></provider>
  <provider><name>Listed First</name><gsm><network-id mcc="234" mnc="30"/><apn value="first.listed"><usage type="internet"/></apn></gsm></provider>
</country><country code="us">
  <provider><name>AT&amp;T</name><gsm><network-id mcc="310" mnc="410"/><apn value="NXTGENPHONE"/><apn value="broadband"><usage type="mms"/></apn></gsm></provider>
  <provider><name>Verizon</name><gsm><network-id mcc="311" mnc="480"/><apn value="vzwims"><usage type="internet"/></apn><apn value="vzwinternet"><usage type="internet"/></apn></gsm></provider>
</country></serviceproviders>`;

test("providersFor lists every provider of a network with its APNs", () => {
  const p = providersFor(MULTI, "23415");
  assert.deepEqual(p.map((x) => x.provider), ["Lebara UK", "Vodafone"]);
  assert.deepEqual(p[1].apns[1], { apn: "internet", usage: ["internet"], username: "web", password: "web", auth: "pap" });
  assert.equal(providersFor(MULTI, "23420")[0].primary, false);
  assert.equal(providersFor(MULTI, "31041")[0], undefined);
});

test("pick: the SIM's name wins over an MVNO listed first; IMS APNs are skipped", () => {
  const p = providersFor(MULTI, "23415");
  assert.equal(findGsmApn(MULTI, "23415").apn, "uk.lebara.mobi");                 // what NetworkManager does
  assert.equal(pick(p, { spn: "Vodafone UK" }).apn, "internet");
  assert.equal(pick(p, { spn: "Vodafone UK" }).why, "spn");
  assert.equal(pick(p, { spn: "Lebara" }).apn, "uk.lebara.mobi");
  assert.equal(pick(p, { network: "vodafone UK" }).apn, "internet");              // no SPN on the card: the network's name
  assert.equal(pick(p, {}).apn, "uk.lebara.mobi");                                // nothing to go on: the first, like NM
});

test("pick: primary=\"true\" first, primary=\"false\" last", () => {
  assert.equal(pick(providersFor(MULTI, "23430"), {}).apn, "second.listed");
  assert.equal(pick(providersFor(MULTI, "23420"), {}).apn, "three.co.uk");
  assert.equal(pick(providersFor(MULTI, "23420"), { spn: "Tiny MVNO" }).apn, "tiny.mvno");
});

test("pick: Verizon gets vzwinternet, AT&T's unmarked APN is used", () => {
  assert.equal(findGsmApn(MULTI, "311480").apn, "vzwims");                        // NetworkManager
  assert.equal(pick(providersFor(MULTI, "311480"), { spn: "Verizon Wireless" }).apn, "vzwinternet");
  assert.equal(findGsmApn(MULTI, "310410"), null);                                // NetworkManager: APN not found
  assert.equal(pick(providersFor(MULTI, "310410"), { spn: "AT&T" }).apn, "NXTGENPHONE");
});

test("auto: the SIM's home network first (roaming), then the visited one, then the network default", () => {
  const f = "/tmp/apndb-auto-" + process.pid + ".xml";
  fs.writeFileSync(f, MULTI);
  _reset();
  const roam = auto({ simId: "311480", spn: "Verizon Wireless", netId: "23415", network: "Vodafone UK" }, f);
  assert.equal(roam.apn, "vzwinternet"); assert.equal(roam.by, "sim"); assert.equal(roam.nm, "uk.lebara.mobi");
  const mvno = auto({ simId: "99901", spn: "Unknown MVNO", netId: "23420", network: "3" }, f);
  assert.equal(mvno.apn, "three.co.uk"); assert.equal(mvno.by, "network");
  const none = auto({ simId: "99901", netId: "99902" }, f);
  assert.equal(none.apn, ""); assert.equal(none.by, "default"); assert.equal(none.nm, null);
  assert.equal(auto({ simId: "23415", spn: "Vodafone UK" }, f).username, "web");
  fs.unlinkSync(f);
  _reset();
  assert.equal(auto({ simId: "23415" }, "/nonexistent.xml").by, "default");
  _reset();
});

test("sameName", () => {
  assert.ok(sameName("T-Mobile", "T-Mobile(Telekom)"));
  assert.ok(sameName("Vodafone UK", "vodafone"));
  assert.ok(!sameName("O2", "O2 UK"));                     // too short to trust
  assert.ok(!sameName("Three", "Tesco Mobile"));
});

// Carriers a first tester is likely to have. Checked against the installed database (20261111 on the phone); this
// documents what NetworkManager will ask the network for. Skipped where the database is not installed.
// [SIM MCC+MNC, the card's SPN, the APN the phone must choose]
const REAL = [
  ["310260", "T-Mobile", /^fast\.t-mobile\.com$/],      // T-Mobile US (Mint, Metro and most T-Mobile MVNOs carry 310-260)
  ["310410", "AT&T", /^NXTGENPHONE$/i],                  // AT&T: its own entry marks no usage; NetworkManager takes AweSIM's
  ["311480", "Verizon Wireless", /^vzwinternet$/i],      // Verizon: NetworkManager would take vzwims (IMS)
  ["23415", "Vodafone UK", /vodafone|^internet$/i],      // Vodafone UK: NetworkManager would take Lebara's
  ["26202", "Vodafone", /vodafone/i],                    // Vodafone DE
  ["302720", "Rogers", /rogers|ltemobile/i],             // Rogers
  ["302610", "Bell", /bell/i],                           // Bell
];
test("installed database: the phone's choice for big carriers", { skip: !fs.existsSync(DB) && "no mobile-broadband-provider-info here" }, () => {
  _reset();
  for (const [id, spn, re] of REAL) {
    const r = auto({ simId: id, spn, netId: id });
    assert.equal(r.by, "sim", id);
    assert.match(r.apn, re, id + " -> " + r.apn + " (" + r.provider + ", NetworkManager: " + r.nm + ")");
  }
});
