// #282: "Open with" and the share sheet offer a type's default app even when its entry is NoDisplay (phone-mods.desktop
// for .phonemod files; Files opened them in Firefox before), while other NoDisplay and Hidden entries stay out.
// A fake gio on util.mjs's PATH (~/.local/bin) answers `gio mime` like the real one.
// node --test shell/test/share-appsfor.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "appsfor-"));
const H = path.join(TMP, "home"), APPS = path.join(H, ".local/share/applications");
process.env.HOME = H; process.env.XDG_RUNTIME_DIR = path.join(TMP, "run");
for (const d of [".local/bin", ".local/share/applications"]) fs.mkdirSync(path.join(H, d), { recursive: true });
fs.mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
fs.writeFileSync(path.join(H, ".local/bin/gio"), `#!/bin/sh
case "$2" in
  application/x-phone-mod) printf '%s\\n' 'Default application for “application/x-phone-mod”: zz-mods.desktop' 'Registered applications:' '	zz-mods.desktop' '	zz-browser.desktop' '	zz-helper.desktop' '	zz-gone.desktop' 'Recommended applications:' '	zz-mods.desktop' ;;
  text/x-gone) printf '%s\\n' 'Default application for “text/x-gone”: zz-gone.desktop' 'Registered applications:' '	zz-gone.desktop' '	zz-browser.desktop' ;;
  *) echo "No default applications for “$2”"; exit 0 ;;
esac
`, { mode: 0o755 });
const entry = (id, name, extra = "") => fs.writeFileSync(path.join(APPS, id), `[Desktop Entry]\nType=Application\nName=${name}\nExec=true %f\n${extra}`);
entry("zz-mods.desktop", "Mods", "NoDisplay=true\n");
entry("zz-browser.desktop", "Browser");
entry("zz-helper.desktop", "Helper", "NoDisplay=true\n");
entry("zz-gone.desktop", "Gone", "Hidden=true\nNoDisplay=true\n");

const { appsFor } = await import("../share.mjs");

test("the default app is offered first even when it is NoDisplay; other NoDisplay and Hidden entries are not", async () => {
  const apps = await appsFor("application/x-phone-mod");
  assert.deepEqual(apps.map((a) => a.label), ["Mods", "Browser"]);
  assert.equal(apps[0].id, "app:zz-mods.desktop");
});

test("a Hidden default is still left out", async () => {
  assert.deepEqual((await appsFor("text/x-gone")).map((a) => a.label), ["Browser"]);
});

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
