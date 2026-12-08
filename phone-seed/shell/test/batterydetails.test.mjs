// node --test shell/test/batterydetails.test.mjs (moved from tests/ in #80: tools/test-all.sh never ran it there)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stalled, compute, speedLabel, slopeW, packWh, chargeSummed, record, parseBcc, qmaxHealth } from "../batterydetails.mjs";

const base = { capacity: 70, status: "Charging", health: "Good", chargeType: "Fast", temp: 455, voltage: 3894000, current: 77000, power: -15202201,
  cycles: 120, oem: false, chargeFull: 4700000, chargeDesign: 4800000, usb: { online: 1, voltage: 4933000, current: 500000, limit: 1500000, type: "C" }, ucsi: { online: 1, voltage: 5000000, current: 100000 } };
const NOW = 1e12, M = 60000;

test("speed labels", () => {
  assert.equal(speedLabel(2.5), "Slow charging");
  assert.equal(speedLabel(7.5), "Charging");
  assert.equal(speedLabel(18), "Charging");
  assert.equal(speedLabel(18.1), "Fast charging");
});

test("device snapshot: input power wins, bogus -15 W battery power is rejected", () => {
  const d = compute(base, [], NOW);
  assert.equal(d.chargeW, 2.5);
  assert.equal(d.chargeSource, "input");
  assert.equal(d.speed, "Slow charging");
  assert.equal(d.charger.current, 500);
  assert.equal(d.charger.limit, 1500);
  assert.ok(d.batteryW <= 2.5 && d.batteryW > 1.5);
  assert.ok(d.toFullSec > 3600 && d.toFullSec < 86400);
  assert.equal(d.battery.tempC, 45.5);
  assert.equal(d.battery.voltage, 7.79);
  assert.equal(d.battery.healthPct, 98);
});

test("fast charger", () => {
  const d = compute({ ...base, power: -20e6, usb: { online: 1, voltage: 9e6, current: 3e6, type: "PD" } }, [], NOW);
  assert.equal(d.chargeW, 27);
  assert.equal(d.speed, "Fast charging");
  assert.equal(d.batteryW, 23);
});

test("no input reading: rate from level history", () => {
  const wh = packWh(base);
  const hist = [{ t: NOW - 20 * M, l: 60, c: 1 }, { t: NOW - 10 * M, l: 65, c: 1 }, { t: NOW - M, l: 69, c: 1 }];
  const w = slopeW(hist, true, wh, NOW);
  assert.ok(Math.abs(w - (0.09 * wh) / (19 / 60)) < 1e-6);
  const d = compute({ ...base, usb: { online: 1, voltage: 0, current: 0 } }, hist, NOW);
  assert.equal(d.chargeSource, "level");
  assert.ok(d.chargeW > 5 && d.chargeW < 20);
});

test("slope ignores other state, too short, wrong direction", () => {
  const wh = 36;
  assert.equal(slopeW([{ t: NOW - 10 * M, l: 50, c: 0 }, { t: NOW, l: 60, c: 0 }], true, wh, NOW), null);
  assert.equal(slopeW([{ t: NOW - 30000, l: 50, c: 1 }, { t: NOW, l: 51, c: 1 }], true, wh, NOW), null);
  assert.equal(slopeW([{ t: NOW - 10 * M, l: 60, c: 1 }, { t: NOW, l: 50, c: 1 }], true, wh, NOW), null);
  assert.equal(slopeW([{ t: NOW - 10 * M, l: 60, c: 1 }, { t: NOW, l: 60, c: 1 }], true, wh, NOW), null);
});

test("discharging: time left from power_now, and from history", () => {
  const r = { ...base, status: "Discharging", power: 2.0e6, usb: { online: 0, voltage: 0, current: 0 } };
  let d = compute(r, [], NOW);
  assert.equal(d.speed, null);
  assert.equal(d.chargeW, null);
  assert.equal(d.plugged, false);
  assert.ok(Math.abs(d.toEmptySec - (0.7 * packWh(r) / 2) * 3600) < 2);
  d = compute({ ...r, power: -15e6 }, [{ t: NOW - 30 * M, l: 80, c: 0 }, { t: NOW, l: 70, c: 0 }], NOW);
  assert.ok(d.drawW > 5 && d.drawW < 10, String(d.drawW));
  d = compute({ ...r, power: 0 }, [], NOW);
  assert.equal(d.toEmptySec, null);
});

test("full and not charging", () => {
  assert.equal(compute({ ...base, status: "Full", capacity: 100 }, [], NOW).toFullSec, null);
  const d = compute({ ...base, status: "Not charging" }, [], NOW);
  assert.equal(d.status, "Not charging");
  assert.equal(d.speed, null);
});

test("taper makes the last 20 percent slower", () => {
  const a = compute({ ...base, capacity: 80 }, [], NOW).toFullSec;
  const b = compute({ ...base, capacity: 60 }, [], NOW).toFullSec;
  assert.ok(b > a * 1.4 && b < a * 1.6);
});

test("record keeps 24 h, skips repeats", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bh-")), "h.json");
  record(50, "Charging", NOW, f);
  record(50, "Charging", NOW + 1000, f);
  record(51, "Charging", NOW + 2000, f);
  record(51, "Discharging", NOW + 3000, f);
  record(52, "Charging", NOW + 25 * 3600000, f);
  const h = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.deepEqual(h.map((p) => p.l), [52]);
});

test("stalled: charging status but flat level", () => {
  const flat = [{ t: NOW - 20 * M, l: 9, c: 1 }, { t: NOW - 5 * M, l: 9, c: 1 }];
  assert.equal(stalled(flat, NOW), true);
  assert.equal(compute({ ...base, capacity: 9 }, flat, NOW).stalled, true);
  assert.equal(stalled([{ t: NOW - 20 * M, l: 9, c: 1 }, { t: NOW - 5 * M, l: 10, c: 1 }], NOW), false);
  assert.equal(stalled([{ t: NOW - 5 * M, l: 9, c: 1 }, { t: NOW - M, l: 9, c: 1 }], NOW), false);
});

test("a jump in the level history never claims more into the pack than the charger gives", () => {
  // 64 -> 70 percent in 10 min (the gauge re-estimating), 2.5 W in: the slope alone says ~10 W
  const hist = [{ t: NOW - 10 * M, l: 64, c: 1 }, { t: NOW - 5 * M, l: 67, c: 1 }, { t: NOW - 60000, l: 70, c: 1 }];
  const d = compute(base, hist, NOW);
  assert.ok(d.batteryW <= 2.5 * 0.95 + 0.05, "batteryW " + d.batteryW);
});

test("pack energy: generic path counts both cells, oplus_oem_gauge sums are not doubled", () => {
  const live = { voltage: 3850000, chargeFull: 1445000, chargeDesign: 4000000 };      // kernel #150, oem_gauge off
  const oem = { voltage: 3850000, chargeFull: 2890000, chargeDesign: 4800000 };       // oem_gauge on: full 2 x fcc
  const a = packWh({ ...live, oem: false }), b = packWh({ ...oem, oem: true });
  assert.ok(Math.abs(a - 1.445 * 3.85 * 2) < 1e-9);
  assert.ok(Math.abs(b - 2.890 * 3.85) < 1e-9);
  assert.ok(Math.abs(a - b) < 1e-9, "same battery, same energy in both modes");
  // parameter unknown: the 4.8 Ah design capacity identifies the summed form
  assert.equal(chargeSummed({ ...oem, oem: null }), true);
  assert.equal(chargeSummed({ ...live, oem: null }), false);
  assert.ok(Math.abs(packWh({ ...oem, oem: null }) - b) < 1e-9);
  // the parameter wins over the design value
  assert.equal(chargeSummed({ ...oem, oem: false }), false);
  // no charge_full: design capacity of the right kind
  assert.ok(Math.abs(packWh({ voltage: 3850000, oem: true }) - 4.8 * 3.85) < 1e-9);
  assert.ok(Math.abs(packWh({ voltage: 3850000, oem: false }) - 2.4 * 3.85 * 2) < 1e-9);
  // energy_full from a driver wins
  assert.equal(packWh({ energyFull: 17000000, oem: true, chargeFull: 2890000 }), 17);
  // time left uses it: 50% on 2 W
  const d = compute({ ...oem, oem: true, capacity: 50, status: "Discharging", power: 2e6, current: 500000, usb: { online: 0 } }, [], NOW);
  assert.ok(Math.abs(d.toEmptySec - 0.5 * b / 2 * 3600) < 2);
});

// oem_bcc as kernel #154 printed it on 2026-10-28 (oem_gauge: fcc 838 mAh, soh 36)
const BCC_154 = "dod0_1=1980\ndod0_2=1984\ndod0_passed_q=-1\nqmax_1=2277\nqmax_2=2256\nqmax_passed_q=-1\nvoltage_cell1=4345\n" +
  "voltage_cell2=4344\ntemp=350\ncurrent_ua=0\nsoc_ext_1=879589\nsoc_ext_2=879349\nraw=0x7bc 0x7c0 0xffffffff 0x8e5\n";

test("oem_bcc parse and Qmax health", () => {
  const b = parseBcc(BCC_154);
  assert.equal(b.qmax_1, 2277);
  assert.equal(b.qmax_2, 2256);
  assert.equal(b.dod0_passed_q, -1);
  assert.equal(b.raw, undefined);
  assert.deepEqual(parseBcc(null), {});
  const h = qmaxHealth(b);
  assert.equal(h.pct, 94);                      // the weaker cell: 2256 / 2400
  assert.deepEqual(h.qmaxMah, [2277, 2256]);
  assert.equal(qmaxHealth({ qmax_1: 2277 }), null);
  assert.equal(qmaxHealth({ qmax_1: 2277, qmax_2: 0 }), null);
  assert.equal(qmaxHealth({ qmax_1: 2277, qmax_2: 65535 }), null);
  assert.equal(qmaxHealth({ qmax_1: 2600, qmax_2: 2500 }).pct, 100);
});

test("health on kernel #154: Qmax estimate, not the learned 838 mAh, and the percent flagged as low", () => {
  const live = { ...base, chargeFull: 838000, chargeDesign: 4000000, oem: false, soh: 100, bcc: parseBcc(BCC_154) };
  const d = compute(live, [], NOW);
  assert.equal(d.battery.healthPct, 94);
  assert.equal(d.battery.healthBasis, "qmax");
  assert.equal(d.battery.healthEstimate, true);
  assert.equal(d.battery.fullMah, 838);
  assert.equal(d.battery.learnedCellMah, 838);
  assert.equal(d.battery.percentLow, true);
  // oplus_oem_gauge on: charge_full is the two-cell sum, the per-cell learned value is half of it
  const oem = compute({ ...live, chargeFull: 1676000, chargeDesign: 4800000, oem: true }, [], NOW);
  assert.equal(oem.battery.learnedCellMah, 838);
  assert.equal(oem.battery.percentLow, true);
  // a learned full close to Qmax: no warning
  assert.equal(compute({ ...live, chargeFull: 2200000 }, [], NOW).battery.percentLow, false);
  // no oem_bcc (another kernel): the old learned-over-design number, still marked as an estimate, no warning
  const old = compute({ ...live, bcc: {} }, [], NOW);
  assert.equal(old.battery.healthPct, 21);
  assert.equal(old.battery.healthBasis, "learned");
  assert.equal(old.battery.percentLow, false);
  assert.equal(compute({ ...live, bcc: {}, chargeFull: null }, [], NOW).battery.healthBasis, "soh");
});
