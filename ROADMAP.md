# Roadmap

Where Weirdfish is going, roughly in order. Nothing here has a date. This is a small project, and priorities move
when the hardware surprises us. What is broken today is in [KNOWN-ISSUES.md](KNOWN-ISSUES.md).

## 1. First public release

- Boot a release image built from the public tree on a wiped phone and walk every screen: the first-boot firmware
  install, setup, a renamed user account, SSH off by default. Done once for release 8.1 on the development phone
  (2026-11-25), and for the 8.2 rebuild on 2026-12-05 (first-boot setup, fingerprint enrolment and unlock; the
  written-up results are pending). Still to do on a second phone.
- Publish the image without Qualcomm or OnePlus firmware, with checksums, plus a packages archive so a build from
  the repository doesn't need every package compiled by hand.
- Test the steps that have only been written down: firmware extraction over adb, the slot preparation and `vbmeta`
  commands, the partition backup loop, and going back to Android. Turn the slot preparation into one script.
- Screenshots and a short video taken with demo data.

## 2. Over-the-air updates

Today the shell updates through a git repository on the phone, packages through pacman, and the kernel through a
manual tool. The plan is one update path a stranger can trust, from the phone's Software update screen:

1. **Package the system.** The shell, the apps and the system overlay become pacman packages (`ovaltine-shell`,
   `ovaltine-apps`, `ovaltine-system`), with install scripts that carry your settings across versions.
2. **A signed package repository.** An `[ovaltine]` pacman repository hosted on GitHub Releases, signed with a
   project GPG key. The image ships an `ovaltine-keyring` package so the phone only accepts packages signed with it.
   Two channels: stable and beta.
3. **Kernel updates through the A/B slots.** A new kernel goes to the slot that isn't running. If it fails to boot,
   the phone falls back to the old one by itself.
4. **Staged upstream updates.** Arch Linux ARM packages are pinned or staged, so an upstream change that breaks
   something can't reach phones before it has been tested on one.
5. **Release notes and a publish script.** The Software update screen shows what changed, and one script (or a
   GitHub Actions workflow) builds and publishes a release.

Every update keeps the snapshot before it, so a bad one can be rolled back as today.

## 3. Calls and cellular

- Mobile data and SMS with a real SIM, then MMS. Reports from other countries and carriers help a lot here
  ([docs/SIM-TESTING.md](docs/SIM-TESTING.md)).
- Voice calls with audio, then VoLTE. Release 8.2 has the call sound path (proven in a loopback on a simulated call);
  next is a real call with a SIM. VoLTE is the hard part: the 10T's modem expects Android's IMS stack.
- Emergency calling. Until it works, the phone refuses emergency numbers and says why.

## 4. Hardware parity

The goal is every part of the phone working as well as on stock, cameras first.

- **Cameras**: the hardware image processor instead of the GPU software one, phase-detect autofocus, the 50 MP mode,
  stabilisation (gyro-based for video, then the optical stabiliser), daylight tuning, 4K60 video. Ship the new auto
  white balance (libcamera 0.7.2-19, now only on the development phone) in the next image after a daylight photo test.
- **Fingerprint**: a haptic you can feel on each touch, calibration on a second phone, and a decision on whether a
  finger may answer sudo or system prompts (today only the lock screen uses it).
- **Audio**: speaker protection on the audio DSP, so the volume cap can go; USB-C headsets; Bluetooth audio tested
  with real devices.
- **Stability**: find the cause of the rare hard resets; recover a wedged display without a reboot.
- **Power**: wake from sleep by Bluetooth, Wi-Fi and touch; lower idle drain; the panel's low-power mode for the
  always-on display.
- **NPU**: Hexagon compute for on-device models.
- **Sensors**: the gyroscope for browsers and the standard sensor service.

## 5. Apps

- **Android apps**: smoother Waydroid integration (notifications, sharing, file access) on top of what works now.
- **Steam**: better performance for x86 games through FEX and Proton, and controller support tested with more pads.
- **More native apps** that fit a phone screen, through the app store.
- **Agents**: more agents and models to choose from, more ways for them to use the phone safely, and finer
  permissions than "root or nothing".

## 6. Other phones

Weirdfish is built for one phone, but most of it isn't specific to the 10T. The shell, apps, agents, update system
and image build are meant to carry over to other phones with a mainline kernel. Phones on the same Snapdragon 8+ Gen 1
(SM8475) or 8 Gen 1 (SM8450) are the easiest next targets. [docs/PORTING.md](docs/PORTING.md) lists what a port needs.
This waits for the 10T to be in good shape and for someone with another phone to do the bring-up.

## 7. Builds and tools

- Run the Mac-side tools (flashing, firmware) on Linux as well. The plain `fastboot` steps for a Linux computer
  ([docs/INSTALL.md](docs/INSTALL.md), section 9.1) flashed release 8.1 on 2026-11-25; the helper scripts are still
  Mac-only.
- A CI workflow that runs `tools/release/public-tree --scan` and checks the shell scripts on every push.
- Sign each release's `SHA256SUMS` with the project key ([docs/RELEASES.md](docs/RELEASES.md)).
- A reproducible build in CI, so anyone can check a release image matches the source.
