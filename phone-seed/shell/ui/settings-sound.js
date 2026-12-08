// Settings > Sound (ui lane, board #75, issue #679 and #981; parity B27). The sound mode the phone has no switch for
// (the 10T has no alert slider): Ring, Vibrate or Silent, as Android's sound mode and the iPhone's ring/silent switch.
// Then the ringtone, notification and media volumes (#199: notifications have their own level, as on Android, and the
// volume pill's streams panel sets the same ones), the ringtone and the notification
// tone (each previews as you pick, Done keeps it), and the way to the alarm sounds and Haptics. Server: shell/sounds.mjs
// (GET/POST /api/sounds, /api/sounds/preview), /api/controls for the media volume. Called once by settings.js.
import { choiceRow } from "./choice.js";

export function soundPage(h) {
  const { makePage, group, cards, row, el, api, toast, haptic, sums, open, slider, segmented } = h;
  const p = makePage("sound", "Sound", load);
  group("soundMode", "", p.body);
  group("soundVolume", "Volume", p.body);
  group("soundSounds", "Sounds", p.body);

  const MODES = [["ring", "Ring"], ["vibrate", "Vibrate"], ["silent", "Silent"]];
  const SAYS = { ring: "Calls and notifications ring and vibrate as each app is set",
    vibrate: "Calls and notifications vibrate without a sound", silent: "No sounds or vibrations. Alarms still ring" };
  const CHEV = '<svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg>';
  function nav(label, sub, target) {
    const r = el("button", "st-row st-nav-row");
    r.type = "button";
    const g = el("div", "grow");
    g.append(el("span", "", label));
    if (sub) g.append(el("span", "dim", sub));
    const c = el("span", "st-chev");
    c.innerHTML = CHEV;
    r.append(g, c);
    r.onclick = () => { haptic("tick"); if (open) open(target); };
    return r;
  }
  const pad = (card, label, ctl) => { const d = el("div", "st-pad"); d.append(el("span", "", label), ctl); card.append(d); return d; };
  const label = (m) => (MODES.find((x) => x[0] === m) || MODES[0])[1];
  function summary(s) { if (sums.sound && s) sums.sound.textContent = label(s.mode); }

  async function save(body) {
    let r = null;
    try { r = await api("/api/sounds", body); } catch { r = null; }
    if (!r || r.ok === false) { toast((r && r.error) || "Couldn't change it"); load(); return null; }
    summary(r);
    return r;
  }

  async function load() {
    let s, c;
    try { [s, c] = await Promise.all([api("/api/sounds"), api("/api/controls").catch(() => null)]); } catch { s = null; }
    for (const k of ["soundMode", "soundVolume", "soundSounds"]) cards[k].textContent = "";
    if (!s || s.ok === false) { cards.soundMode.append(row("Sound settings unavailable")); return; }
    summary(s);

    const says = el("div", "st-pad st-mode-says");
    says.style.cssText = "padding-top:0;color:var(--text-dim);font-size:calc(13px * var(--t))";
    says.textContent = SAYS[s.mode] || "";
    pad(cards.soundMode, "Mode", segmented(MODES, s.mode, async (m) => {
      says.textContent = SAYS[m];
      const r = await save({ mode: m });
      if (r && m !== "silent") api("/api/haptic", { pattern: "notify" }).catch(() => {});      // a buzz says vibrate and ring are on
    }));
    cards.soundMode.append(says);

    pad(cards.soundVolume, "Ringtone", slider(s.ringVolume, () => {}, async (v) => {
      const r = await save({ ringVolume: v });
      if (r && r.mode === "ring") api("/api/sounds/preview", { ringtone: r.ringtone }).catch(() => {});      // hear the new level
    }));
    pad(cards.soundVolume, "Notifications", slider(s.notifyVolume ?? s.ringVolume, () => {}, async (v) => {
      const r = await save({ notifyVolume: v });
      if (r && r.mode === "ring") api("/api/sounds/preview", { sound: r.sound === "none" ? "chime" : r.sound }).catch(() => {});
    }));
    if (c && c.volume) pad(cards.soundVolume, "Media", slider(c.volume.value, (v) => api("/api/controls/volume", { value: v }).catch(() => {}), (v) => api("/api/controls/volume", { value: v }).catch(() => {})));

    const rings = (s.ringtones || []).map((t) => [t.id, t.name]);
    const tones = [...(s.tones || []).map((t) => [t.id, t.name]), ["none", "None"]];
    cards.soundSounds.append(
      choiceRow({ label: "Ringtone", items: rings, cur: s.ringtone, haptic, title: "Ringtone",
        preview: (id) => api("/api/sounds/preview", { ringtone: id }).catch(() => {}), onPick: (id) => save({ ringtone: id }) }),
      choiceRow({ label: "Notifications", sub: "Each app can have its own in Notifications", items: tones, cur: s.sound, haptic, title: "Notification sound",
        preview: (id) => { if (id !== "none") api("/api/sounds/preview", { sound: id }).catch(() => {}); }, onPick: (id) => save({ sound: id }) }),
      nav("Alarms", "Alarm sound and volume", "alarms"),
      nav("Haptics", "Vibration strength", "haptics"),
    );
  }
  return { summary: () => api("/api/sounds").then(summary).catch(() => {}) };
}
