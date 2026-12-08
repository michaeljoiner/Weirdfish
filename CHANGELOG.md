# Changelog

Notable changes between releases. Each release lists what changed, what was tested on a phone (model and kernel
build) and what wasn't. What a release contains and how to check it: [docs/RELEASES.md](docs/RELEASES.md).

## Unreleased (in the source, not in the 8.2 image)

Changes made after the 8.2 image was built. They are in this source tree, and most were tried on the development phone as
live changes, but the 8.2 release files don't have them; they go into the next release.

- Send a key to the phone: a one-time pairing sheet takes an OpenCode key or an SSH public key from a computer on the
  same Wi-Fi or USB link, and refuses private keys.
- A show/hide eye on every password and passcode field: lock screen, SSH card, passcode change, sudo prompts and
  Security.
- Haptics you can feel across the phone: a stronger key tick and a firmer fingerprint touch.
- Fingerprint: the first tap on the reader always opens the passcode pad or says why it can't unlock.
- Picture-in-picture floats again after its page drops it on a track change.
- Browser: room for Chromium's own dialogs; pointer lock no longer crashes it.
- OpenCode: a new sign-in reaches the running server, and "Invalid credential" offers to sign in again.
- "Undo this turn" also removes apps an agent made and puts back apps it changed.
- The assistant listens with the streaming recognizer when no final-text helper is installed.
- The home window always fits portrait, even while the screen is still rotating.
- Home screen widgets: Weather, Clock, Battery, Up next, Note and Now playing in small, medium and large sizes, placed
  from the home screen's edit mode > Widgets; agents can build more to the same standard ([phone-seed/docs/WIDGETS.md](phone-seed/docs/WIDGETS.md)).
- Agent turns end with a clear row: Done, the steps, what changed and Undo, or Stopped and why. A banner says so when
  you are in another app.
- "While an agent works" (Settings > Privacy, Settings > Agents and the Agents app): no "Confirm it's you" for the
  agent's taps and texts on your unlocked phone while a task you started runs, or ask once every 15 minutes, or every
  time. Payments, passwords and security settings always ask.
- Fingerprint unlock no longer flashes black. Stability fixes across the shell. The camera hides a live
  wallpaper under its viewfinder.

## 8.2 (2026-12-04)

First public release. Developer preview. Everything below was tried on the one development phone (CPH2417), mostly
as live changes on top of release 8.1 on that phone. The corrected 8.2 image was flashed to that phone
from Windows with WSL on 2026-12-01 and checked on 2026-12-02 (first-boot firmware copy, setup flow, SSH off, serial
login prompt, sensors; [docs/INSTALL.md](docs/INSTALL.md), section 16). It has not been installed on a second phone.
8.2 was rebuilt on 2026-12-04 with the fixes below folded in (boot and vendor_boot unchanged); that rebuilt image
(userdata only) was flashed to the same phone from Windows with WSL on 2026-12-05 and checked that evening: the
first-boot firmware copy and reboot, the setup flow up to SSH switched on from Settings (a fingerprint enrolled and
unlocked the lock screen), the boot journal, Ask, the Camera, Picture in picture and the media card. Most of the late
fixes were checked live on the phone before the rebuild.

Calls and cellular (no SIM has been in the phone, so none of this has met a real network):

- Call sound: during a mobile call the phone turns on the audio DSP's voice path, and turns it off when the call
  ends. Each phone builds the voice image from its own stock calibration files at boot; no vendor calibration is
  shipped. Tested with a loopback on a simulated call: the microphone echo came through, with no DSP errors. A real
  call, VoLTE and the call volume levels are untested.
- Emergency numbers (911, 112 and others) are refused on every call path, with a clear reason on the Emergency
  screen and in the Phone app.
- The phone picks the mobile data APN from the SIM's home network, and shows its choice in Settings > Cellular.
- SIM-aware screens: unlocking a locked SIM, cellular bars over apps, call screens on the lock screen. Checked with
  a simulated modem (`phone-fake-modem`).

Setup and shell:

- First-boot setup and the welcome tour are one flow. A reload resumes on the same page instead of starting over
  (in 8.1 it looped back through pages already done). Signing in to an agent stays inside setup.
- Setup's Wi-Fi page shows that it is searching, and "Connecting" is no longer shown in red.
- New setup pages: "Your apps" (choose which apps stay on Home; Browser, Camera, Settings, Files, Phone, Messages and
  Photos always stay) and "Popular sites" (all unticked; ticked sites become web apps).
- No web apps are preinstalled any more; Google Maps and Gmail can be added from Popular sites.
- Default dock: Browser and Camera. Voice recorder, Player, Documents, Calculator and Share start in the App Library.
- New Camera and Photos icons.
- Smoother swipe to dismiss in the notification shade (not yet tried by hand on the phone).
- Glide typing works in terminals.
- Weather: opens on your location when allowed, and sends one alert per weather event instead of repeats.
- Setup polish: the Wi-Fi page keeps the typed password while connecting and shows the error in the open box;
  "Name your agent" offers Agent and Computer as presets or a name of your own; the Wallpaper page opens on a real
  wallpaper; Get apps and Popular sites say what kind of app each row is. Google News and Gemini get their icons,
  and every Home app name is one colour.
- The shell's UI glyphs ship again: 8.2's first build had blank password eye toggles and empty lock-screen circles.
- The Phone app is a plain SIM dialer, with no Google Voice text.

Lock screen:

- No torch or camera circles on the lock screen until first-run setup is done.
- Corner shortcuts are configurable, and empty corners show no circle.
- Touch and hold the lock screen to customize it: clock style, weight and tint (worked out from the top of
  the wallpaper), layout, the widget row and the corner shortcuts. Changing lock-screen shortcuts needs the
  passcode while locked. The URW fonts and zoom levels have not been checked by hand on the phone yet.
- Lock screen editor polish: its top bar sits under the status bar, clear of the selfie camera; the clock style
  row scrolls freely and snaps; clearer selected states, one type scale and 44 px targets; tidier shortcut and widget
  pickers; no jump of the notifications as it opens. The notification list always gets two and a half cards and the
  clock gives way; the clock is centred exactly, and the "big date" and "free" layouts no longer wrap.

Agents:

- New agent: OpenRouter, on the OpenCode engine, with your own API key. Passes its tests; not yet used with a real
  key.
- Antigravity is shown as "Gemini (Antigravity)", and release images include it again (8.1 shipped without it after
  a build script error).
- Agents, voice assistant and computer use: an agent is never shown as signed in without real credentials,
  and sign-in state stays in sync everywhere; OpenCode's model list is live, with Free tags and a one-tap switch
  to another free model when a free quota runs out. Voice & Search routes to OpenCode first and falls back to a
  signed-in AI, with a slimmer default tool set. A Session Pill shows a running agent session (on the lock screen
  without private details). An idle OpenCode server is recycled after 90 seconds to stop a CPU leak after use.
- Search Ask and voice questions no longer fail with "AI service hit an error" on OpenCode's free tier: without
  an OpenCode Go sign-in the phone never sends a Go or paid model, and uses your saved free model or a checked free
  default. Covered by tests; Agents chat already worked.
- Ask and voice: a finished task's result is kept as background instead of being answered again (the echo
  after a task), and a task started from Search Ask is titled with its request in the Agents list, not "Voice".
- "Search YouTube for X" and similar requests open the site's own search directly instead of a long screen-driving
  task, and an agent says plainly when it needs the owner.
- App-building tasks check and screenshot the app with `app-check --render` and then finish, instead of spending
  minutes on a hand-made headless browser.
- "Undo this turn" also puts back settings an agent changed through the phone API, such as the accent colour.
- Screen reading gives correct positions while the on-screen keyboard is up, so a tap by label no longer hits the
  keyboard.

Media and camera:

- Media controls are Android-style cards: cover art behind a tinted scrim, app name, output chip, seek bar and
  previous/next, shown compact in the notification shade and full in the control center (and on the lock screen). A
  tap opens the player's app; swiping a paused card away stops the player.
- Camera colour: libcamera 0.7.2-19 white balance picks the light source from the sensor image, the ambient colour
  sensor and priors, for every camera, with no grey-world fallback. The design, results and limits are in the
  repository's white balance notes. Not in the 8.2 image: the rebuild installs libcamera 0.7.2-8 and phone-hdrplus
  2026.11.20, so this runs on the development phone only, until a later release.
- Camera video and stills: the front preview is no longer upside down; a recording started within 5 seconds
  of a lens switch is no longer lost (0 lost in 28 tries); sound no longer drops out in some clips (it did in 4 of
  25, 12 of 12 clean after the fix); preview, video and ISP stills use saturation 1.15 like HDR+ photos; video
  thumbnails come from a settled frame. Every lens records hardware H.264 with stereo AAC, 4K and 24 fps included,
  and stills worked 20 of 20 on all lenses. Tested in a dark room: daylight colour accuracy is not measured.

Install scripts: in images built after the first 8.2 build; the 8.2 image that was walked on 12-01 does not have them:

- `flash-all --release DIR` flashes a downloaded release from Linux, WSL or a Mac, with a strict checksum check;
  `tools/wsl-attach` attaches the 10T to WSL in any mode; `tools/back-to-android` follows INSTALL section 13 with
  `fastboot erase`; `release.sh --build` checks the modules on the image it wrote.
- SSH on a release image is a switch that is off by default, takes keys only and needs your passcode to turn on.
- The first-boot splash says what is happening during the firmware copy.
- Without the GPU's firmware the phone shows "The screen can't start" instead of staying on the boot screen forever; the serial console still offers a login. 8.2 stays on the boot screen in that case.

Browser:

- Website notifications, with web push delivered while the browser sleeps (seen on the phone, 1 to 3 seconds), and
  unread-count badges on Home (not yet seen on screen).
- Tab grid with live thumbnails, a choice of new tab page, find in page, an optional bottom address bar.
- Links to app stores offer the web version or the Android app in Waydroid.
- The browser's GPU sandbox helper is now built from source; 8.1 images ran the browser without it.
- Picture in picture: a playing video floats when you leave a web app (YouTube's PiP button and the
  browser menu work too), with a grip, corner snap, a close X and a throw off the edge; a tap restores it inline,
  still playing. No PiP over the lock screen. Checked on the phone with YouTube and Vimeo, 20 of 20 enter/restore
  rounds with a clean kernel log. Known gaps: leaving a CNN live stream floats nothing, and after a screen-off lock
  PiP comes back only on the next trip Home.

Fixes for faults found on 8.1:

- `phone-crashd` restarted every 5 seconds and Settings > Privacy > Diagnostics stayed empty, because its state
  folder was never created on release images.
- The fingerprint reader was missing from the 8.1 image. Its backend (`fingerprint/fpjv-backend`, MIT) is public
  since 2026-11-27 and built into every image, so 8.2 has the reader; enrolment in first-boot setup worked on the
  rebuilt image (2026-12-05), and the finger unlocked the lock screen. The per-touch haptic is too weak to feel (see
  [KNOWN-ISSUES.md](KNOWN-ISSUES.md)).

Still not working or not proven: emergency calls (refused on purpose), real calls, mobile data, SMS and MMS with a
SIM, and the items in [KNOWN-ISSUES.md](KNOWN-ISSUES.md).

## 8.1 (2026-11-25)

Not published. The first release image flashed and booted on a phone.

- Built from the public source tree and scanned, then flashed to the development phone (CPH2417) from a Linux
  computer with plain `fastboot` ([docs/INSTALL.md](docs/INSTALL.md), section 9.1) on 2026-11-25. It booted, the
  first-boot setup was completed, and a later firmware check found all 796 firmware files in place.
- Faults found on the phone, all addressed in 8.2: no fingerprint backend in the image, so setup said the reader was
  not available; the Gemini (Antigravity) agent missing; the browser running without its GPU sandbox helper;
  `phone-crashd` restarting every 5 seconds with an empty Diagnostics page; setup looping back through finished
  pages.
- Since kernel build 188, a reboot always clears a display freeze caused by pausing a hardware-decoded H.264 video.
- No phone calls, VoLTE or emergency calls. Mobile data and SMS untested with a SIM.
