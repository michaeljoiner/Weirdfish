// Start a program with exactly these arguments, with no shell, Lua or Hyprland parsing them (sandbox audit,
// 2026-11-04: a notification's desktop-entry name went into a `gtk-launch NAME` shell line, so a crafted
// notification ran code as the owner on a tap). The argv goes into a private file and the launch line carries only a
// random token: `bin/hypr exec <PHONE_DIR>/bin/exec-argv <token>`; exec-argv reads the file and execs the argv.
// The file stays (a day) so the switcher's relaunch of the app (bin/app-run's saved command) still finds it.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DAY = 24 * 3600 * 1000;

export function launchDir() {
  return path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`, "phone-launch");
}

// argv: a non-empty list of strings (no NUL). hypr(...args): bin/hypr. Returns hypr's promise, or null if refused.
export function execArgv(argv, { hypr, phoneDir, dir = launchDir(), id } = {}) {
  if (!Array.isArray(argv) || !argv.length || !argv.every((a) => typeof a === "string" && !a.includes("\0"))) return null;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  try {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      if (Date.now() - fs.lstatSync(p).mtimeMs > DAY) fs.rmSync(p, { force: true });
    }
  } catch { /* best effort */ }
  const tok = crypto.randomBytes(12).toString("hex");
  fs.writeFileSync(path.join(dir, tok + ".json"), JSON.stringify(argv), { mode: 0o600, flag: "wx" });
  const helper = path.join(phoneDir, "bin/exec-argv");
  return hypr("exec", ...(id && /^[a-z0-9][a-z0-9._-]{0,40}$/.test(id) ? ["--id", id] : []), helper + " " + tok);
}
