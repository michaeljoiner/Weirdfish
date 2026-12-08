// Every phone-*.service that restarts itself must never hit systemd's start limit (#80). With the default
// (5 starts in 10 s) a daemon that crashes at start, e.g. the server after an agent leaves a syntax error in a
// shell/*.mjs file, ends in start-limit-hit and stays dead until reboot, taking the home screen with it.
// The fix is the phone-shell pattern: StartLimitIntervalSec=0 in [Unit] plus a RestartSteps back-off.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const DIR = new URL("../../systemd/", import.meta.url).pathname;

// Settings of one unit with its drop-ins (prefix "phone-.service.d" and "<unit>.d"), last one wins.
function settings(name) {
  const files = [join(DIR, name)];
  for (const d of ["phone-.service.d", name + ".d"]) {
    const p = join(DIR, d);
    if (existsSync(p)) for (const f of readdirSync(p).sort()) if (f.endsWith(".conf")) files.push(join(p, f));
  }
  const out = {};
  for (const f of files) {
    let section = "";
    for (const raw of readFileSync(f, "utf8").split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#") || line.startsWith(";")) continue;
      const sec = /^\[(.+)\]$/.exec(line);
      if (sec) { section = sec[1]; continue; }
      const kv = /^([A-Za-z]+)=(.*)$/.exec(line);
      if (kv) out[`${section}.${kv[1]}`] = kv[2];
    }
  }
  return out;
}

const units = readdirSync(DIR).filter(f => /^phone-.*\.service$/.test(f) && !f.endsWith("@.service"));

test("there are restarting phone units to check", () => {
  const restarting = units.filter(u => /^(always|on-failure|on-abnormal)$/.test(settings(u)["Service.Restart"] || ""));
  assert.ok(restarting.includes("phone-server.service"), "phone-server restarts itself");
  assert.ok(restarting.length >= 10, `found ${restarting.length}`);
});

for (const u of units) {
  const s = settings(u);
  if (!/^(always|on-failure|on-abnormal)$/.test(s["Service.Restart"] || "")) continue;
  test(`${u} never hits the start limit and backs off`, () => {
    assert.equal(s["Unit.StartLimitIntervalSec"], "0", "StartLimitIntervalSec=0 must be in [Unit] ([Service] is ignored)");
    assert.ok(Number(s["Service.RestartSteps"]) > 0, "RestartSteps back-off so a crash loop does not spin every RestartSec");
    assert.ok(s["Service.RestartMaxDelaySec"], "RestartMaxDelaySec caps the back-off");
  });
}
