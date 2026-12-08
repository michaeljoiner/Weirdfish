// Files under $XDG_RUNTIME_DIR have one owner each (2026-11-07). activities.mjs once wrote its live activity list to
// phone-activity, the owner's last-activity time that util.mjs writes and idled.py watches, and removed it when no
// activity was up: idled saw it as activity, the bar read a number where it wanted a list, and the screen timed out
// early after the assistant (media's #37). This test finds every module that writes (or removes) a phone-* file in
// the runtime dir, in shell/*.mjs, shell/*.py and bin/*, and fails when two write the same one, unless SHARED says
// why that is by design.   node --test shell/test/runfiles.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const SEED = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
// file -> the modules that may write it, and why it is shared. A writer not listed here fails the test: activities.mjs
// would have, since phone-activity is shared on purpose but only among modules that write the same thing (a time).
const SHARED = {
  "phone-activity": { writers: ["shell/util.mjs", "shell/assistant.mjs", "shell/agentuse.mjs"],
    why: "the owner's last activity (Date.now()), written by what the owner uses without touching the screen; idled.py restarts the screen timeout on it" },
  "phone-screen": { writers: ["bin/power-key", "bin/aod", "shell/idled.py"], why: "the screen state (on, aod, off): who switches the screen writes it" },
  "phone-idle-dim": { writers: ["shell/idled.py", "shell/util.mjs", "bin/power-key", "shell/autobright.py"], why: "the level idled dimmed from, handed on to the wake or the AOD; autobright puts the owner's restored level in it while the screen is dimmed" },
  "phone-locker-ready": { writers: ["shell/phone-locker.py", "shell/server.mjs"], why: "the locker sets it when it holds the lock; the server clears it before it starts one" },
  "phone-lock-shown": { writers: ["bin/power-key", "bin/aod"], why: "a handshake between the power key and the always-on view" },
  "phone-lock-drawn": { writers: ["bin/power-key", "bin/aod"], why: "the page's 'lock screen drawn' signal, cleared by whoever waits for it" },
  "phone-locker-drawn": { writers: ["shell/phone-locker.py", "bin/aod"], why: "the locker's own 'drawn' signal (#169); bin/aod clears it and keeps the panel dark until it is back" },
  "phone-aod": { writers: ["bin/aod", "bin/power-key", "shell/idled.py", "shell/autobright.py"], why: "bin/aod's flag and saved level while the always-on view is up; power-key seeds the level (aod_dim) before aod on, idled removes a stale flag before it retries sleep (#142), autobright puts the owner's restored level in it so the wake brings it back" },
  "phone-saver-bright": { writers: ["shell/autobright.py", "bin/power-profile"], why: "the brightness percent battery saver took away: power-profile saver writes it, autobright writes it when it caps the owner's restored level under saver at boot, power-profile normal restores it and removes it" },
  "phone-modeset": { writers: ["shell/rotate.py", "bin/power-profile"], why: "a 'modeset happened' signal for idled (#357): whoever changes the panel mode touches it" },
  "phone-vol-undo": { writers: ["bin/vol-key", "bin/power-key"], why: "vol-key leaves the level from before a press; power-key puts it back on the screenshot chord and removes it (#145)" },
};

const files = [];
for (const dir of ["shell", "bin"]) {
  for (const n of fs.readdirSync(path.join(SEED, dir))) {
    const f = path.join(SEED, dir, n);
    if (!fs.statSync(f).isFile()) continue;
    if (dir === "shell" && !/\.(mjs|py)$/.test(n)) continue;
    files.push(path.relative(SEED, f));
  }
}

const NAME = /phone-[a-z0-9][a-z0-9.-]*[a-z0-9]/;
// the runtime-dir file names a module writes or removes
function writes(rel) {
  const text = fs.readFileSync(path.join(SEED, rel), "utf8");
  const out = new Set();
  const lines = text.split("\n");
  if (rel.endsWith(".mjs")) {
    // constants: const X = path.join(RUN_DIR|RUN, "phone-...")
    const consts = {};
    for (const m of text.matchAll(/const\s+(\w+)\s*=\s*path\.join\(\s*(?:RUN_DIR|RUN|runDir\(\)|process\.env\.XDG_RUNTIME_DIR[^,]*)\s*,\s*"(phone-[^"]+)"\s*\)/g)) consts[m[1]] = m[2];
    for (const l of lines) {
      if (!/(writeFileSync|rmSync|unlinkSync|renameSync|writePrivate|appendFileSync|openSync\([^)]*["']w)/.test(l)) continue;
      const inline = l.match(/path\.join\(\s*(?:RUN_DIR|RUN|runDir\(\)|process\.env\.XDG_RUNTIME_DIR[^,]*)\s*,\s*"(phone-[^"]+)"/);
      if (inline) out.add(inline[1]);
      for (const [k, v] of Object.entries(consts)) if (new RegExp("\\b" + k + "\\b").test(l)) out.add(v);
    }
  } else if (rel.endsWith(".py")) {
    const consts = {};
    for (const m of text.matchAll(/^(\w+)\s*=\s*os\.path\.join\(\s*\w+\s*,\s*"(phone-[^"]+)"\s*\)/gm)) consts[m[1]] = [m[2]];
    // a loop over runtime paths: for keeper in (os.path.join(RUN, "phone-aod"), ...) then write_text(keeper, ...)
    // (autobright.py, 2026-11-18 audit: these writes went unseen)
    for (const m of text.matchAll(/^\s*for\s+(\w+)\s+in\s+[([](.*)$/gm)) {
      const names = [...m[2].matchAll(/os\.path\.join\([^"]*"(phone-[^"]+)"\s*\)/g)].map((x) => x[1]);
      if (names.length) consts[m[1]] = names;
    }
    // the dir argument may be a call, os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid()) (rotate.py)
    const INLINE = /os\.path\.join\((?:[^,()]|\((?:[^()]|\([^()]*\))*\))*,\s*"(phone-[^"]+)"/;
    for (const l of lines) {
      if (!/(open\([^)]*["'](w|a)|open\(.*,\s*["'][wa]b?["']\s*\)|os\.replace|os\.remove|os\.unlink|write_text|\.unlink\()/.test(l)) continue;
      const inline = l.match(INLINE);
      if (inline) out.add(inline[1]);
      for (const [k, v] of Object.entries(consts)) if (new RegExp("\\b" + k + "\\b").test(l)) for (const n of v) out.add(n);
    }
  } else {
    // shell: > "$run/phone-x", rm -f "$run/phone-x", mv ... "$run/phone-x", and the same through a variable
    // (flag="$run/phone-aod" ... > "$flag", bin/aod)
    const vars = {};
    for (const m of text.matchAll(/^\s*(\w+)="\$(?:run|XDG_RUNTIME_DIR|RUN)\/(phone-[a-z0-9.-]+)"\s*$/gm)) vars[m[1]] = m[2];
    for (const l of lines) {
      if (/^\s*#/.test(l)) continue;
      for (const m of l.matchAll(/(?:>\s*|rm\s+-f\s+|mv\s+\S+\s+)"?\$(?:run|XDG_RUNTIME_DIR|RUN)\/(phone-[a-z0-9.-]+)/g)) out.add(m[1]);
      for (const m of l.matchAll(/(?:>\s*|rm\s+-f\s+|mv\s+\S+\s+)"?\$\{?(\w+)\}?"?/g)) if (vars[m[1]]) out.add(vars[m[1]]);
    }
  }
  return [...out].filter((n) => NAME.test(n) && !n.endsWith(".sock"));
}

test("each phone-* file in the runtime dir has one writer, or a reason to share", () => {
  const by = {};
  for (const rel of files) for (const n of writes(rel)) (by[n] = by[n] || new Set()).add(rel);
  const clashes = Object.entries(by).filter(([n, w]) => w.size > 1 && (!SHARED[n] || [...w].some((m) => !SHARED[n].writers.includes(m))))
    .map(([n, w]) => n + ": " + [...w].join(", ") + (SHARED[n] ? " (allowed: " + SHARED[n].writers.join(", ") + ")" : ""));
  assert.deepEqual(clashes, [], "two modules write the same runtime file:\n  " + clashes.join("\n  "));
});

test("the detector sees the 2026-11-07 clash", () => {
  // what activities.mjs looked like: a const in the runtime dir and a write and a remove of it
  const fake = path.join(SEED, "shell", ".runfiles-probe.mjs");
  fs.writeFileSync(fake, 'const FLAG = path.join(RUN_DIR, "phone-activity");\nfs.writeFileSync(FLAG, "[]"); fs.rmSync(FLAG, { force: true });\n');
  try {
    assert.deepEqual(writes(path.relative(SEED, fake)), ["phone-activity"]);
    assert.ok(writes("shell/util.mjs").includes("phone-activity"), "util.mjs writes phone-activity");
    assert.ok(!writes("shell/activities.mjs").includes("phone-activity"), "activities.mjs no longer does");
  } finally { fs.rmSync(fake, { force: true }); }
});
