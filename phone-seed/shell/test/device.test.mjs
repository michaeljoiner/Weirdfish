// Plain-node checks for shell/device.mjs (GET /api/device, /api/device/weather).
// Run: node phone-seed/shell/test/device.test.mjs   (no framework, no phone needed: a fake sysfs tree stands in)

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// util.mjs creates ~/.local/share/phone on import: point HOME at a scratch dir first; fake /sys and runtime dir.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "phone-device-test-"));
process.env.HOME = tmp;
const SYS = path.join(tmp, "sys"), RUNDIR = path.join(tmp, "run");
process.env.PHONE_SYSFS = SYS;
process.env.XDG_RUNTIME_DIR = RUNDIR;
const put = (rel, v) => { const f = path.join(SYS, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, String(v) + "\n"); };
// Three clusters as on the 10T: policy0 = cpu0-3, policy4 = cpu4-6, policy7 = cpu7
const POL = { 0: ["0-3", 1555200, 1785600, 1785600], 4: ["4 5 6", 768000, 2496000, 2496000], 7: ["7", 2361600, 2995200, 2995200] };
for (const [n, [cpus, cur, cap, max]] of Object.entries(POL)) {
  put(`devices/system/cpu/cpufreq/policy${n}/related_cpus`, cpus);
  put(`devices/system/cpu/cpufreq/policy${n}/scaling_cur_freq`, cur);
  put(`devices/system/cpu/cpufreq/policy${n}/scaling_max_freq`, cap);
  put(`devices/system/cpu/cpufreq/policy${n}/cpuinfo_max_freq`, max);
  put(`devices/system/cpu/cpufreq/policy${n}/scaling_governor`, "schedutil");
}
const ZONES = [["cpu0-thermal", 44000], ["cpu1-thermal", 46000], ["cpu2-thermal", 44000], ["cpu3-thermal", 44400],
  ["cpu4-top-thermal", 50000], ["cpu4-bottom-thermal", 48000], ["cpu6-top-thermal", 52000], ["cpu7-top-thermal", 60000],
  ["cpu7-middle-thermal", 61000], ["gpu-top-thermal", 41600], ["gpu-bottom-thermal", 42600], ["skin-msm-thermal", 39953],
  ["pm8350-thermal", 37000], ["vbat-lvl0-thermal", 0]];
ZONES.forEach(([type, t], i) => { put(`class/thermal/thermal_zone${i}/type`, type); put(`class/thermal/thermal_zone${i}/temp`, t); });
put("class/devfreq/3d00000.gpu/cur_freq", 220000000);
fs.mkdirSync(RUNDIR, { recursive: true });
fs.writeFileSync(path.join(RUNDIR, "phone-thermal-gear"), "4\n");

const D = await import("../device.mjs");

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message.split("\n")[0]}`); }
}

await test("parseSections: empty means all, list and string forms, dedupe", () => {
  assert.deepEqual(D.parseSections(undefined).list, D.SECTIONS);
  assert.deepEqual(D.parseSections("").list, D.SECTIONS);
  assert.deepEqual(D.parseSections([]).list, D.SECTIONS);
  assert.deepEqual(D.parseSections("cpu,battery").list, ["cpu", "battery"]);
  assert.deepEqual(D.parseSections(["CPU", "cpu", " os "]).list, ["cpu", "os"]);
  assert.deepEqual(D.parseSections("cpu battery").list, ["cpu", "battery"]);
});

await test("parseSections: an unknown section is an error naming the valid ones", () => {
  const r = D.parseSections("cpu,gps");
  assert.match(r.error, /unknown section "gps"/);
  assert.match(r.error, /battery/);
});

await test("cpuList reads ranges and lists", () => {
  assert.deepEqual(D.cpuList("0-3"), [0, 1, 2, 3]);
  assert.deepEqual(D.cpuList("4 5 6"), [4, 5, 6]);
  assert.deepEqual(D.cpuList("7"), [7]);
  assert.deepEqual(D.cpuList(""), []);
});

await test("splitTerse handles nmcli escapes", () => {
  assert.deepEqual(D.splitTerse("*:My\\:Net:80"), ["*", "My:Net", "80"]);
});

await test("cpu section: clusters by policy, temps per cluster from the core's zones, gpu, skin, gear", async () => {
  const s = await D.snapshot(["cpu"]);
  assert.equal(s.ok, true);
  const c = s.cpu;
  assert.deepEqual(c.clusters.map((x) => x.name), ["little", "big", "prime"]);
  assert.deepEqual(c.clusters[0].cpus, [0, 1, 2, 3]);
  assert.equal(c.clusters[0].curMHz, 1555);
  assert.equal(c.clusters[0].tempMaxC, 46);
  assert.equal(c.clusters[0].tempAvgC, 44.6);
  assert.equal(c.clusters[1].sensors, 3);
  assert.equal(c.clusters[1].tempMaxC, 52);
  assert.equal(c.clusters[2].tempMaxC, 61);
  assert.equal(c.clusters[2].tempAvgC, 60.5);
  assert.equal(c.clusters[2].maxMHz, 2995);
  assert.equal(c.cores, 8);
  assert.equal(c.tempMaxC, 61);
  assert.equal(c.tempC, 48);           // the median of the nine CPU sensors
  assert.equal(c.gpu.curMHz, 220);
  assert.equal(c.gpu.tempMaxC, 42.6);
  assert.equal(c.skinC, 40);
  assert.equal(c.thermalGear, 4);
});

await test("snapshot never throws: sections that cannot be read are null with a reason", async () => {
  const s = await D.snapshot(["os", "storage", "memory"]);
  assert.equal(s.ok, true);
  assert.deepEqual(s.sections, ["os", "storage", "memory"]);
  assert.equal(typeof s.os.kernel, "string");
  assert.equal(typeof s.os.uptimeSec, "number");
  assert.ok(s.storage.root && s.storage.root.totalGB > 0);
  assert.equal(typeof s.ms, "number");
  if (s.memory === null) assert.ok(s.errors && s.errors.memory);   // no /proc/meminfo on a Mac
});

await test("handle: routes, query sections, unknown section, other paths", async () => {
  assert.equal(await D.handle("/api/devices", "GET", {}, new URL("http://x/api/devices")), undefined);
  assert.equal(await D.handle("/api/battery", "GET", {}, new URL("http://x/api/battery")), undefined);
  const bad = await D.handle("/api/device", "GET", {}, new URL("http://x/api/device?sections=bogus"));
  assert.equal(bad.ok, false);
  assert.ok(Array.isArray(bad.sections));
  const one = await D.handle("/api/device", "GET", {}, new URL("http://x/api/device?sections=os"));
  assert.deepEqual(one.sections, ["os"]);
  assert.equal(one.cpu, undefined);
  const viaPost = await D.handle("/api/device", "POST", { sections: ["cpu"] });
  assert.deepEqual(viaPost.sections, ["cpu"]);
});

await test("weather: a bad day fails before any network call", async () => {
  const r = await D.handle("/api/device/weather", "GET", {}, new URL("http://x/api/device/weather?day=someday"));
  assert.equal(r.ok, false);
  assert.match(r.error, /day must be/);
});

// ---- weather shaping ----
// 2026-10-21 is a Wednesday. Forecast at a place 7 h behind UTC.
const daily = { time: [], weather_code: [], temperature_2m_max: [], temperature_2m_min: [], precipitation_probability_max: [], precipitation_sum: [],
  wind_speed_10m_max: [], uv_index_max: [], sunrise: [], sunset: [] };
for (let i = 0; i < 10; i++) {
  const d = new Date(Date.UTC(2026, 9, 21 + i)).toISOString().slice(0, 10);
  daily.time.push(d); daily.weather_code.push(i === 1 ? 61 : 0); daily.temperature_2m_max.push(20 + i); daily.temperature_2m_min.push(10);
  daily.precipitation_probability_max.push(i === 1 ? 80 : 0); daily.precipitation_sum.push(i === 1 ? 25.4 : 0); daily.wind_speed_10m_max.push(16.0934);
  daily.uv_index_max.push(3); daily.sunrise.push(d + "T07:15"); daily.sunset.push(d + "T18:20");
}
const hourly = { time: [], temperature_2m: [], weather_code: [], precipitation_probability: [] };
for (let h = 0; h < 48; h++) {
  const t = new Date(Date.UTC(2026, 9, 21, h)).toISOString().slice(0, 13) + ":00";
  hourly.time.push(t); hourly.temperature_2m.push(h >= 18 && h < 30 ? 5 + (h % 3) : 15); hourly.weather_code.push(h === 20 ? 3 : 0); hourly.precipitation_probability.push(h === 22 ? 40 : 0);
}
const W = { name: "Portland", label: "Portland, Oregon", region: "Oregon", units: "us", offset: -7 * 3600, here: false,
  current: { temperature_2m: 10, apparent_temperature: 8, weather_code: 2, relative_humidity_2m: 70, wind_speed_10m: 10, wind_gusts_10m: 20, precipitation: 0, is_day: 1 },
  daily, hourly };
const NOW = Date.parse("2026-10-21T20:00:00Z");   // 13:00 local

await test("resolveDay: words, weekdays, weekend, dates and offsets", () => {
  assert.deepEqual(D.resolveDay(null, "2026-10-21").offsets, [0]);
  assert.deepEqual(D.resolveDay("tomorrow", "2026-10-21").offsets, [1]);
  assert.deepEqual(D.resolveDay("Friday", "2026-10-21").offsets, [2]);
  assert.deepEqual(D.resolveDay("wednesday", "2026-10-21").offsets, [0]);
  assert.deepEqual(D.resolveDay("weekend", "2026-10-21").offsets, [3, 4]);
  assert.deepEqual(D.resolveDay("weekend", "2026-10-25").offsets, [0]);   // Sunday: today only
  assert.deepEqual(D.resolveDay("2026-10-24", "2026-10-21").offsets, [3]);
  assert.deepEqual(D.resolveDay("5", "2026-10-21").offsets, [5]);
  assert.match(D.resolveDay("2026-10-01", "2026-10-21").error, /past/);
  assert.match(D.resolveDay("next week", "2026-10-21").error, /day must be/);
});

await test("weatherReport: today has current conditions in the owner's units", () => {
  const r = D.weatherReport(W, null, NOW);
  assert.equal(r.ok, true);
  assert.equal(r.units.temperature, "F");
  assert.equal(r.localDate, "2026-10-21");
  assert.equal(r.current.temperature, 50);
  assert.equal(r.current.condition, "Partly cloudy");
  assert.equal(r.days.length, 1);
  assert.equal(r.days[0].high, 68);
  assert.equal(r.days[0].weekday, "wednesday");
  assert.equal(r.days[0].windMax, 10);
  assert.equal(r.days[0].sunset, "18:20");
  assert.equal(r.place.label, "Portland, Oregon");
});

await test("weatherReport: tomorrow, metric units, rain", () => {
  const r = D.weatherReport({ ...W, units: "metric" }, "tomorrow", NOW);
  assert.equal(r.current, undefined);
  assert.equal(r.units.temperature, "C");
  assert.equal(r.days[0].date, "2026-10-22");
  assert.equal(r.days[0].condition, "Rain");
  assert.equal(r.days[0].precipChance, 80);
  assert.equal(r.days[0].precipitation, 25.4);
  assert.equal(r.days[0].high, 21);
});

await test("weatherReport: weekend gives two days, tonight gives the overnight low", () => {
  const w = D.weatherReport(W, "weekend", NOW);
  assert.deepEqual(w.days.map((d) => d.weekday), ["saturday", "sunday"]);
  const t = D.weatherReport({ ...W, units: "metric" }, "tonight", NOW);
  assert.equal(t.tonight.low, 5);
  assert.equal(t.tonight.condition, "Overcast");
  assert.equal(t.tonight.precipChance, 40);
});

await test("weatherReport: past the end of the forecast is an error", () => {
  const r = D.weatherReport(W, "12", NOW);
  assert.equal(r.ok, false);
  assert.match(r.error, /forecast only reaches 2026-10-30/);
});

console.log(`\n${passed} passed, ${failed} failed`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
