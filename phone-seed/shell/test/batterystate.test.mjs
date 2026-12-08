// #133 item 2: the battery's level and state, read async, shared, kept until a power_supply change (30 s at most).
// node --test shell/test/batterystate.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PS = fs.mkdtempSync(path.join(os.tmpdir(), "ps-")), B = path.join(PS, "qcom-battmgr-bat");
fs.mkdirSync(B);
const put = (c, s) => { fs.writeFileSync(path.join(B, "capacity"), c + "\n"); fs.writeFileSync(path.join(B, "status"), s + "\n"); };
process.env.PHONE_POWER_SUPPLY = PS;
const S = await import("../batterystate.mjs");

test("reads level and state; kept until a change; a change reads afresh", async () => {
  put(57, "Discharging");
  assert.deepEqual(await S.battery(), { capacity: 57, status: "Discharging" });
  put(58, "Charging");
  assert.deepEqual(await S.battery(), { capacity: 57, status: "Discharging" });     // kept
  S.changed();
  assert.deepEqual(await S.battery(), { capacity: 58, status: "Charging" });
});

test("callers at the same moment share one read; a read from before a change is not kept", async () => {
  S.changed(); put(40, "Discharging");
  const [a, b] = await Promise.all([S.battery(), S.battery()]);
  assert.equal(a, b);                                                               // the same object: one read
  S.changed();
  const early = S.battery();
  S.changed(); put(41, "Discharging");
  await early;
  assert.equal((await S.battery()).capacity, 41);
});

test("no battery: nulls, never a throw", async () => {
  fs.rmSync(B, { recursive: true }); S.changed();
  assert.deepEqual(await S.battery(), { capacity: null, status: null });
});
