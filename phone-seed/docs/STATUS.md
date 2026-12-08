# Status

Where the port stands, 2026-12-05. This page is kept short and current. The full hardware table is
[HARDWARE.md](HARDWARE.md); faults a user will hit are in the repository's KNOWN-ISSUES.md. The older dated snapshots
(2026-10-19 to 2026-11-01) were moved to the repository's internal status archive and are not on the phone.

Anything marked **unverified** below has not been seen working on the phone.

## Release

- 8.2 is the first public release, a developer preview. It is not published yet.
- The rebuilt 8.2 image (built 2026-12-04 from commit 641cc62) was flashed to the development phone, a OnePlus 10T
  (CPH2417), on 2026-12-05, and first-boot setup was walked on it. It has never been installed on a second phone.

## Hardware in short

- **Works:**
  - display at 60 to 120 Hz, touch, GPU, brightness, rotation
  - Wi-Fi and the Bluetooth radio
  - sensors, deep sleep, charging (USB PD up to about 17 W)
  - the session lock with a passcode
- **Fingerprint:** works.
  - On the 8.2 image the owner enrolled a finger in first-boot setup and unlocked the lock screen with it
    (2026-12-05).
  - The haptic tick for each enrol touch fires but is too weak to feel (open).
  - Unverified: a finger at passcode prompts, sudo or polkit. No PAM fingerprint module is wired, so these ask for
    the passcode.
  - Calibrated on one phone only.
  - Details: [SECURITY.md](SECURITY.md), "Fingerprints".
- **Cameras:** partial.
  - All four lenses take photos.
  - Since 2026-12-04 every lens records video with hardware H.264 and stereo AAC, including 4K and 24 fps.
  - The new auto white balance (libcamera 0.7.2-19, phone-hdrplus 2026.12.03) is on the development phone only. The
    8.2 image has libcamera 0.7.2-8 (`pacman -Q libcamera` shows which).
  - Daylight colour accuracy is unmeasured.
  - Details: [CAMERA.md](CAMERA.md).
- **Partial or untested:**
  - speakers (held 6 dB below full, no speaker protection)
  - calls, mobile data and SMS (never tried with a SIM)
  - GPS outdoors
  - NFC with a real tag
  - USB host mode with a device
  - Bluetooth audio
  - Steam (light games only)
- **Not possible on this phone:**
  - alert slider (none on the 10T)
  - USB 3 and DisplayPort (the port is USB 2.0)
  - SuperVOOC fast charging (not pursued)
  - AV1 hardware decode
  - Google Camera and Gboard

## Shipped 2026-12-03 to 2026-12-05

All of these are in main and in the 8.2 rebuild, except the camera white balance.

| Feature | What it does | Checked on the phone |
|---|---|---|
| Picture-in-picture | A playing web video floats when you leave its web app (YouTube's button, auto-enter on Home and quick switch, the Browser menu for other sites). Drag, corner snap, close X, tap to restore. Code: `config/chromium-webapp/pip.js`, `bg.js`, `shell/phone-shell.py`, `bar.py`; [BROWSER.md](BROWSER.md) | Yes, 2026-12-04: YouTube and Vimeo, 20/20 enter/restore rounds, none over the lock screen. Open: after a screen-off lock and unlock it floats again only on the next Home; leaving the CNN live stream didn't float it |
| Media cards | One Android-style card per player, in the drawer (compact), control center and lock screen (full). Cover tint, seek bar, previous/play/next, output chip, tap opens the app, swipe a paused card away. Code: `shell/ui/mediacard.js`, `shell/controls.mjs`; [API.md](API.md) | Yes, Player and Browser. Limits: web apps share the Browser's process, so a web app's card can say Browser; a lock taken while the screen is on shows the card after the next wake |
| Lock screen editor | Touch and hold the lock screen to change the clock style and layout, widgets, the corner quick actions and the wallpaper. The top bar sits clear of the selfie camera. Code: `shell/ui/lockedit.js`, `lockpicker.js`, `lock.js` | Yes: opens, top bar clear, cancel. Unverified: the picker's fling and haptic feel |
| Camera video and stills | Front preview no longer upside down; recordings started soon after a lens switch are no longer lost; no sound dropouts; preview, video and stills at saturation 1.15; better video thumbnails. Code: `shell/camera.mjs`, `shell/cameraview.py`, `apps/camera/app.js` | Yes, in a dark room: every lens records; 20/20 stills. Daylight colour unverified |
| Camera auto white balance | Picks the light source on each sensor's calibrated locus, with the ambient colour sensor as a prior, for preview, video and photos | Installed on the development phone only. Not in the 8.2 image. Tested on synthetic scenes only; real colour unverified |
| Undo of settings | "Undo this turn" also puts back settings an agent changed through the phone API. Code: `shell/settingsjournal.mjs`; [API.md](API.md) | Yes: an agent's accent change was undone |
| Undo of agent-made apps | "Undo this turn" removes an app the agent built in `~/.local/share/phone/apps` and puts back one it changed. Code: `shell/appsjournal.mjs`; [SYSTEM.md](SYSTEM.md) | Unit tests only; not yet checked with a real Undo on the phone |
| Site search | Ask and voice open a site's own search directly ("search YouTube for lofi beats", "search Wikipedia for octopus"). Code: `shell/assistant-intents.mjs`; [ASK.md](ASK.md) | Yes (Wikipedia) |
| App check | Agents check a web app they built with one call, `bin/app-check apps/<id> --render` or the `app_check` tool, and then finish. [APPS.md](APPS.md), [TOOLS.md](TOOLS.md) | Yes, by an agent building a test app |
| Taps with the keyboard up | Screen reading gives correct element positions while the on-screen keyboard is open | Yes |
| SSH off by default | A release image built without an owner key ships sshd off. Settings > Privacy > Diagnostics > SSH turns it on: key only, needs the passcode. [SECURITY.md](SECURITY.md) | SSH off was seen on the first 8.2 image (2026-12-02). The switch itself: unverified on a phone |

## Open

- PiP doesn't come back by itself after a screen-off lock and unlock.
- Fingerprint haptics are too weak to feel.
- Password fields: the show/hide eye is broken in setup and missing on the confirm box.
- Signing in to OpenCode Go in setup asks you to paste a code, which a fresh phone has no way to do.
- Some Chromium dialogs don't fit the phone screen (for example the passkeys QR dialog).
