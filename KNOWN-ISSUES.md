# Known issues

What is broken, risky or unfinished in Weirdfish today, as of 2026-11-28 (release 8.2). Everything here was seen on
the one development phone, a CPH2417. A second phone may show problems nobody has seen yet. Part-by-part status is in
[docs/HARDWARE.md](docs/HARDWARE.md); install-time gaps are in [docs/INSTALL.md](docs/INSTALL.md), section 16.

## Safety first

- **No emergency calls.** The phone refuses 911, 112 and other emergency numbers on purpose, on every call path, and
  says so on the Emergency screen and in the Phone app. Never rely on a Weirdfish phone to call for help.
- **Phone calls are unproven.** Release 8.2 adds call sound: during a mobile call the phone switches the audio DSP's
  voice path on. That path has carried sound in a loopback test on a simulated call, with no SIM in the phone. No real
  call has been made, and VoLTE (which US carriers need) has never been tried.
- **Mobile data, SMS and MMS are untested.** The modem boots and talks to Linux, the phone picks an APN by itself,
  and the screens were checked with a simulated modem, but no SIM has ever been in the phone under Linux. If you have
  one to spare, [docs/SIM-TESTING.md](docs/SIM-TESTING.md) describes a safe ten-minute test.
- **No speaker protection.** Stock Android runs a protection algorithm on the audio DSP that watches the speaker's
  temperature and excursion. Weirdfish doesn't have it yet, so the speakers are held 6 dB below full volume. Don't
  work around the cap.
- **Security.** Unlocked bootloader, no verified boot, no storage encryption, and agents that can run as root once
  you turn them on. [SECURITY.md](SECURITY.md) lists the weak points.

## Faults that can interrupt you

- **Rare hard resets.** The phone has restarted by itself a handful of times over several weeks, with nothing
  written to the crash log. Two happened on 2026-11-17 and 2026-11-18. One lead is a Wi-Fi chip recovery right after
  the phone wakes from sleep. Cause not proven.
- **A paused hardware video can freeze the screen.** Pausing a hardware-decoded H.264 video at the wrong moment has
  wedged the display engine until a reboot. Since kernel build 188 a reboot clears it every time. A way to recover the
  display without a reboot exists in the kernel but nothing calls it yet. If the screen freezes while a video is open,
  hold the power key to restart.
- **Fingerprint.**
  - The backend (`fingerprint/fpjv-backend`, MIT) has been public and built into every image since 2026-11-27. The 8.1
    image predates that and had no reader; 8.2 has it. It still needs the trusted-app files from your own phone's
    firmware, which the first boot copies (`install-firmware`); without them setup skips the fingerprint step.
  - On the 8.2 image (developer's phone, 2026-12-05) one finger enrolled in first-boot setup and unlocked the lock
    screen. The haptic tick for each touch is too weak to feel, so watch the screen instead.
  - Only one phone has been calibrated, and only a few unlocks have been counted (5 of 6 matched on the first touch
    before 8.2), so expect another phone to need its own calibration, and keep the passcode handy.
  - Not tried: a finger at passcode prompts, sudo or system (polkit) prompts. Nothing wires those to the reader (there
    is no PAM fingerprint module), so expect them to ask for the passcode or password.
- **Wi-Fi drops now and then.** The Wi-Fi chip faults after roughly one connection in fifteen. It usually recovers
  by itself within seconds.

## Hardware that works partly

| Part | What is missing |
|---|---|
| Cameras | Slow contrast autofocus (1 to 2 seconds), no optical or electronic stabilisation, 12 MP binned photos only (no 50 MP mode), colour tuning done on one phone and not yet checked in daylight, no camera in browsers or PipeWire apps |
| Video | 4K30 recording; no 4K60, no 10-bit HDR |
| Speakers and microphones | Volume cap (above). Both microphones work; no noise suppression or beamforming yet |
| Bluetooth | Radio and pairing work; Bluetooth audio has never been tried with a real headset |
| GPS | Warm fix seen indoors; outdoor time to first fix not measured |
| NFC | The chip is detected and polls; reading a real tag has not been tried. Card emulation (tap to pay) is out of scope |
| Gyroscope | Reaches games through an input device; browsers and the standard sensor service don't see it yet |
| Charging | Ordinary USB and USB PD rates (about 17 W at most). No SuperVOOC fast charging, and none is planned (heat risk) |
| Battery percentage | The battery's own gauge can hold a wrong learned capacity; a full charge and discharge lets it relearn |
| Always-on display | Lit in the panel's normal mode for a minute; the panel's real low-power mode with the phone asleep is not done |
| USB host | Powering a USB device is built; no keyboard or stick has been tried |
| NPU | Runs test programs on the Hexagon compute DSP; nothing on the phone uses it yet |

## Doesn't work

Emergency calls (refused on purpose), SuperVOOC, USB-C analog headsets (the audio switch isn't described to the
kernel yet), optical stabilisation.

Not possible on this phone at all: video out and USB 3 (the port is USB 2.0), eSIM on the CPH2417, AV1 hardware
decode, the alert slider (the 10T has none).

## New in 8.2 and not yet fully checked on a phone

- **Setup and welcome.** Setup and the welcome tour are now one flow that resumes where you left it. The flow was
  checked on the phone before its last rewrite; the final text and the popular-sites picker were checked off the phone
  only. The developer walked setup on the freshly flashed 8.2 rebuild on 2026-12-05 (fingerprint enrolment worked);
  the results of the rest of that walk aren't written up yet.
- **Camera colour.** The new auto white balance is on the developer's phone only. The 8.2 image still has the older
  libcamera 0.7.2-8, so its colours follow the older tuning. Video recording fixes (sound dropouts, recordings lost
  after a lens switch, upside-down front preview) are in 8.2.
- **Picture-in-picture.** After the screen locks and unlocks, a floating video doesn't come back by itself; going Home
  floats it again. Leaving a live stream in the CNN web app didn't float it (not traced).
- **Media cards.** One Chromium process serves the Browser and every web app, so a web app's card can say "Browser".
  When the phone is locked while its screen is on, the lock screen shows the card only after the next wake.
- **OpenRouter.** The new OpenRouter agent passes its tests but has not been used with a real API key.
- **Website notifications.** Web push arrived on the phone, also while the browser was asleep. Unread-count badges on
  Home and the Settings > Privacy "Website notifications" card have not been seen on screen yet. There is no per-site
  settings page yet.
- **Notification shade.** Swiping a notification away was rewritten to be smooth; it has not been tried by hand on
  the phone yet.
- **Android app links.** Links to app stores now offer the web version or the Android app (through Waydroid). Not yet
  seen on the phone. Waydroid is installed but not set up on a fresh image, so only "Stay on the web" works there.
- **Hyprland rebuild.** 8.2 carries our patched Hyprland 0.56.2 rebuilt as pkgrel 9 against hyprgraphics 0.7 (Arch
  Linux ARM replaced 0.6 after 8.1 was built). Booting, screenshots and screen recording with it have not been checked
  on a phone yet.

## Software and install

- **Release images.** Release 8.1 was flashed to the development phone from a Linux computer on 2026-11-25 and
  booted through first-boot setup. It has not been installed on any other phone. The faults it showed are fixed in
  8.2 (see [CHANGELOG.md](CHANGELOG.md)).
- **First-boot firmware install** ([docs/FIRMWARE.md](docs/FIRMWARE.md)) has run on one phone only. If the copy fails,
  the GPU's firmware is missing and the phone session can't start. On 8.2 the phone hangs on the boot screen; images
  built after 8.2 show "The screen can't start" instead. The modem, sensors and audio DSP are
  missing too. The USB serial console still offers a login, where you fix it by hand.
- **Firmware from builds other than OxygenOS 12 A.09** fails the hash check and needs `--accept-other-build`; whether
  the hardware then works is unknown.
- **Other 10T models** (CPH2413, CPH2415) are untested. The PGP110 (China) is not supported.
- **Banking and payment apps** in Waydroid mostly fail Google's Play Integrity checks.
- **Steam** runs light games only; x86 games go through FEX and Proton.
- **Shell and app updates** don't arrive over the air yet. See [ROADMAP.md](ROADMAP.md).
- **System updates stop at the next Hyprland library change.** Hyprland comes from the phone's own package repo
  ([ovaltine], a folder on the phone), built against the libraries Arch Linux ARM had when the image was made. Those
  libraries (aquamarine, hyprgraphics, hyprutils and others) change about once a month. When one does, `pacman -Syu`
  and the update screen refuse the whole update with "unable to satisfy dependency ... required by hyprland". Nothing
  is changed or broken; updates resume once a rebuilt Hyprland reaches the phone. A hosted [ovaltine] repo with
  automatic rebuilds is planned ([ROADMAP.md](ROADMAP.md), section 2.2).
- **Going back to Android** has been done once, on 2026-12-01 on the development phone, and Android came back. It has
  not been tried on any other phone ([docs/INSTALL.md](docs/INSTALL.md), section 13).

## Reporting a new one

Open an issue on [GitHub](https://github.com/michaeljoiner/Weirdfish/issues) with the model, the OxygenOS build you
installed from, the Weirdfish release, the kernel build (`uname -v`), what you did and what happened. Remove your
IMEI, serial numbers, MAC addresses and anything personal from logs before you paste them. More in
[CONTRIBUTING.md](CONTRIBUTING.md).
