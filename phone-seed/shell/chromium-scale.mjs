// SPDX-License-Identifier: MIT
// Room for Chromium's own dialogs (board #70, docs/BROWSER.md "Chromium's own dialogs").
//
// Chromium draws its modal dialogs (a page's alert/confirm/prompt, "Sign in" for HTTP auth, Passkeys & security keys
// with its QR code, print preview, the device choosers) 448 dip wide inside the tab's window, and they do not shrink.
// Chromium's scale on the phone is the Wayland output scale times GTK's text-scaling-factor: 2.7 x 1.15 leaves the
// window 348 dip, 2.4 x 1.15 leaves 391, so those dialogs ran off the right edge with their buttons out of reach
// (owner 2026-12-05, the passkey QR dialog). No window rule reaches them: they are not windows of their own.
//
// The fix is a scale, not a patch. --force-device-scale-factor=k on Wayland replaces the text factor (measured on
// Chromium 158: devicePixelRatio = output scale x k), so k = logical width / 456 gives Chromium's own UI 456 dip.
// Pages must not change with it, so the profile's default page zoom takes up the difference (text / k): pages lay
// out at the same CSS width and the same device pixels per CSS px as before (measured at 2.7 x 1.15: innerWidth 346
// before, 348 after; devicePixelRatio 3.12 before, 3.10 after). When the window already has 456 dip (Display size
// Small with Text size 100%) nothing is forced and Chromium runs as it always did.
//
// Costs: Chromium's own UI (dialogs, menus, bubbles) is drawn smaller than the phone's Text size asks for, and a
// Text size change reaches open pages at the browser's next start (the zoom is read at start), where it used to be live.
import fs from "node:fs";
import path from "node:path";

export const DIALOG_DIP = 456;      // 448 for the dialog plus a little air

// logicalW: the panel's short side in logical px (px / output scale); text: GTK's text-scaling-factor.
// -> { k, flags, zoomLevel }: the switch to add (none when the window is wide enough) and the default zoom level
// (Chromium's unit: factor = 1.2 ^ level) that keeps pages as they were.
export function chromiumScale(logicalW, text) {
  const none = { k: null, flags: [], zoomLevel: 0 };
  if (!(logicalW > 0) || !(text > 0)) return none;
  const k = Math.floor((logicalW / DIALOG_DIP) * 1000) / 1000;
  if (!(k > 0) || text <= k) return none;
  return { k, flags: [`--force-device-scale-factor=${k}`], zoomLevel: Math.round((Math.log(text / k) / Math.log(1.2)) * 10000) / 10000 };
}

// Is a Chromium running on this profile? (SingletonLock -> "<host>-<pid>")
function profileRunning(profile) {
  try {
    const pid = Number(String(fs.readlinkSync(path.join(profile, "SingletonLock"))).split("-").pop());
    return pid > 0 && fs.existsSync(`/proc/${pid}`);
  } catch { return false; }
}

// Put the default zoom level into a profile's Preferences (partition.default_zoom_level.x, what Settings > Appearance
// > Page zoom writes). Only while no Chromium runs on the profile: a running one ignores new switches as well, and
// writes its own copy of the file back. A marker (.phone-zoom) says the value is ours, so going back to "no forced
// scale" resets only a zoom we set. A Preferences file that does not parse is left alone. -> true when written.
export function setDefaultZoom(profile, level) {
  try {
    if (profileRunning(profile)) return false;
    const dir = path.join(profile, "Default"), file = path.join(dir, "Preferences"), mark = path.join(profile, ".phone-zoom");
    const ours = fs.existsSync(mark);
    if (!level && !ours) return false;
    let prefs = {};
    if (fs.existsSync(file)) {
      prefs = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return false;
    }
    const part = (prefs.partition && typeof prefs.partition === "object") ? prefs.partition : (prefs.partition = {});
    const def = (part.default_zoom_level && typeof part.default_zoom_level === "object") ? part.default_zoom_level : (part.default_zoom_level = {});
    if (Math.abs((Number(def.x) || 0) - level) >= 0.0001) {
      def.x = level;
      fs.mkdirSync(dir, { recursive: true });
      const tmp = file + ".phone-tmp";
      fs.writeFileSync(tmp, JSON.stringify(prefs));
      fs.renameSync(tmp, file);
    }
    if (level) fs.writeFileSync(mark, String(level) + "\n"); else fs.rmSync(mark, { force: true });
    return true;
  } catch (e) {
    console.error("chromium default zoom:", e.message);
    return false;
  }
}
