# Weirdfish

**Linux for the OnePlus 10T (codename `ovaltine`)**: a mainline Linux 7.3-rc7 kernel with project patches, Arch Linux ARM userland, and a touch-oriented phone shell on Hyprland with optional AI agents.

Release 8.2 (developer preview). Tested on one device (North American CPH2417). **No phone call has been made with a SIM card, and emergency numbers are refused by design. Do not rely on this device for emergency calls.**

![Linux 7.3-rc7](https://img.shields.io/badge/kernel-Linux%207.3--rc7-informational)
![Arch Linux ARM](https://img.shields.io/badge/userland-Arch%20Linux%20ARM-1793d1)
![Hyprland 0.56](https://img.shields.io/badge/compositor-Hyprland%200.56-58e1ff)
![Licence MIT and GPL-2.0](https://img.shields.io/badge/licence-MIT%20%2B%20GPL--2.0-lightgrey)

<p align="center"><img src="docs/media/hero.jpg" alt="Weirdfish home screen on a OnePlus 10T over the Windows XP Bliss wallpaper showing icons for Instagram, X, YouTube, Gmail, Google Maps, Terminal, Files, Settings, Agents, Calendar, Clock, Messages, Notes, Photos, Weather and other apps" width="360"></p>

**[Install](#install)** · **[Screenshots](#screenshots)** · **[What works](#what-works)** ·
**[Agents](docs/AGENTS.md)** · **[Build](#build-from-source)** · **[Porting](docs/PORTING.md)** ·
**[Layout](#repository-layout)** · **[Licence](#licence)**

> [!WARNING]
> **Weirdfish is experimental early-stage software. Review these limitations before proceeding.**
>
> - **No emergency calls and untested cellular.** Emergency numbers (911, 112 and others) are blocked by design.
>   Calls, mobile data and SMS have not been tested with a SIM card ([docs/SIM-TESTING.md](docs/SIM-TESTING.md)).
> - **Single-device testing.** Weirdfish has been installed only on one CPH2417 unit. The published 8.2 release files
>   were flashed and set up on that phone on 2026-12-05; see [docs/INSTALL.md](docs/INSTALL.md), section 16, for what
>   was and was not verified.
> - **Security limitations.** No external security audit has been performed. The bootloader remains unlocked (no
>   verified boot), storage is unencrypted, and AI agents gain root access via `phone-sudo` once enabled
>   ([SECURITY.md](SECURITY.md)).
> - **Data loss and hardware risk.** Installation wipes the phone multiple times and writes boot partitions. Unlocking
>   the bootloader may affect manufacturer warranty, and banking or payment apps generally fail without Play Integrity.
> - **No warranty** ([LICENSE](LICENSE)). Not suitable as a primary phone.

## What it is

Weirdfish runs Arch Linux ARM on the OnePlus 10T with a mainline Linux 7.3-rc7 kernel, `pacman`, `systemd`, a
terminal, and root access.

The user interface is a touch-oriented shell on Hyprland: a home screen with pages, folders and widgets; a lock
screen; notifications and quick settings; swipe gestures; and built-in web apps (Camera, Photos, Files, Notes, Clock,
Calendar, Weather, Messages and others). Android apps run in Waydroid, Linux apps install from Flathub via Flatpak,
and Chromium is the default browser.

Optional AI coding agents run on the device via text or voice to modify system configuration, build apps, or operate
apps through UI automation. Each agent turn creates btrfs snapshots so changes can be rolled back. Agents are disabled
by default until enabled and signed into your own provider account; all other phone functions operate without them
([docs/AGENTS.md](docs/AGENTS.md)).

Most filenames and system units use the device codename `ovaltine`; Weirdfish is the name of the system.

## Screenshots

Captured on the development phone. The Wi-Fi SSID, past agent chats and the latest photo thumbnail are blurred; no
other personal data is shown ([docs/media/README.md](docs/media/README.md)). Home screen widgets and the agent Done
row are in this repository and scheduled for the next release; all other features shown are in 8.2.

| | | |
|---|---|---|
| <img src="docs/media/themes.jpg" alt="Home screen with the glass icon style over the water live wallpaper" width="240"> | <img src="docs/media/widgets.jpg" alt="Widgets sheet listing Weather, Clock, Battery, Up next, Note and Now playing widgets in small, medium and large sizes" width="240"> | <img src="docs/media/shade.jpg" alt="Notification shade with quick tiles, a media card playing a demo track and a demo reminder; the Wi-Fi name is blurred" width="240"> |
| Themes, icon styles, live wallpapers | Home screen widgets | Notification shade |
| <img src="docs/media/camera.jpg" alt="Camera app showing flash, night, timer, aspect ratio and white balance controls, macro, 0.6x, 1x and 2x lenses, and Video, Photo and Scan modes" width="240"> | <img src="docs/media/settings.jpg" alt="Settings listing Agents 3 of 5 signed in, Wi-Fi with network name blurred, Cellular No SIM, Bluetooth, Location, Notifications, Sound, Focus, Alarms, Haptics, Security, Emergency and Privacy" width="240"> | <img src="docs/media/agents.jpg" alt="Agents app showing an Ask anything field with provider Claude Code, model opus and effort Default; recent chats blurred" width="240"> |
| Camera: four lenses, 4K30 video | Settings | Agents app |
| <img src="docs/media/agent-browser.jpg" alt="Chromium displaying the OnePlus 10T Wikipedia page with the agent pointer and bottom status pill reading Thinking" width="240"> | <img src="docs/media/agent-done.jpg" alt="Agent chat showing a request for a Christmas live wallpaper, the agent summary and a green Done row" width="240"> | <img src="docs/media/agent-undo.jpg" alt="Agent session in the Agents app showing a change summary, 9 files changed and an Undo button" width="240"> |
| Agent operating Chromium via UI automation | Completed agent turn summary and Done row | Changed file count and Undo button |
| <img src="docs/media/voice.jpg" alt="Voice assistant answer card displayed over the home screen" width="240"> | <img src="docs/media/mod-neon.jpg" alt="Home screen restyled into a neon HUD by an agent mod with glowing icon frames and a cyan status bar" width="240"> | <img src="docs/media/app-built.jpg" alt="Focus Timer app created by an agent on the phone showing 25:00 with Start, Pause and Reset buttons" width="240"> |
| Voice assistant answer card | Home screen modified via a mod | Focus Timer app built by an agent |

First-boot setup screens are documented in [docs/INSTALL.md](docs/INSTALL.md), section 10.

**Video:** [`weirdfish-showcase.mp4`](https://github.com/michaeljoiner/Weirdfish/releases/download/v8.2/weirdfish-showcase.mp4)
(1 min 49 s, vertical, 60 fps, silent, 12 MB), attached to the 8.2 release. Screen recording from the development
phone showing the lock screen and media card, home screen pages and App Library, quick settings, live wallpapers and
icon styles, the on-screen keyboard, Chromium with picture-in-picture, the app switcher, an agent adding a reminder,
Ask from search, and Settings.

## What works

**works** means the feature operates as expected in testing on the CPH2417; **partial** means functional with
documented limitations; **untested** means the software is present but has not been tested with real hardware or a
SIM. Component details: [docs/HARDWARE.md](docs/HARDWARE.md). Open faults: [KNOWN-ISSUES.md](KNOWN-ISSUES.md).

| Feature | Status |
|---|---|
| Emergency calls | refused by design |
| Phone calls and VoLTE | untested (call audio passed a loopback test on a simulated call; never tested with a SIM) |
| Mobile data, SMS and MMS | untested (never tested with a SIM) |
| Display at 60 to 120 Hz, touch, brightness, rotation | works |
| GPU: OpenGL 4.6 and Vulkan 1.4 (Mesa freedreno and turnip) | works |
| Wi-Fi; Bluetooth radio | works (Bluetooth audio untested) |
| Speakers, earpiece, two microphones | partial (speakers capped 6 dB below full volume; no speaker protection yet) |
| All four cameras: 12 MP photos, 4K30 video with hardware H.264 and stereo sound | partial (slow autofocus, no stabilisation, colour tuned on one phone) |
| Fingerprint (under-display reader): enrol, unlock | works on the development phone (calibrated on one phone only) |
| Sensors: accelerometer, compass, light, proximity, gyroscope | works (gyroscope exposed to games only) |
| Deep sleep, charging (USB PD up to about 17 W), battery readout | works (no SuperVOOC fast charging) |
| GPS | partial (indoor warm fix observed; outdoor timing not measured) |
| NFC | partial (chip detected and polls; no real tag read tested) |
| Home screen, lock screen, notifications, quick settings, gestures | works |
| Home screen widgets | works (in source; next release) |
| First-boot setup: password, passcode, fingerprint, Wi-Fi, agents, apps, sites | works (tested on the development phone with the 8.2 image, 2026-12-05) |
| Lock screen: passcode or password, fingerprint, Wayland session lock; clock, widget and corner-action editor; media cards | works |
| Built-in apps: Camera, Photos, Files, Notes, Clock, Calendar, Weather, Player, Recorder, Calculator, Messages | works, some partial |
| Chromium browser with hardware video decode | works |
| Picture-in-picture for web videos | works (does not restore automatically after screen lock/unlock) |
| Website notifications with web push while browser sleeps | partial (push received on phone; Home badges not yet verified on screen) |
| Android apps in Waydroid with GPU and network | works (no Play Integrity; most banking apps fail) |
| Flatpak apps through the Bazaar app store | works |
| Steam (native arm64 client; x86 games through FEX and Proton) | partial (lightweight games only) |
| Agents: Claude Code, OpenCode Go, OpenRouter, Gemini (Antigravity), Codex (user accounts) | works (OpenRouter not yet tested with a live key) |
| Agent UI automation (screen reading, pointer/keyboard input, visible pointer, Stop button) | works |
| Per-turn agent Undo (files, settings and apps changed by the turn) | works |
| Voice: wake word, offline dictation, spoken answers | works |
| Mods: isolated look or behaviour overrides toggled in one app | works |
| Automatic rollback after three failed boots; manual rollback via Volume Up at power-on | works |

## Install

Requirements: a OnePlus 10T (installation wipes all data and carries hardware risk), a computer with `adb` and
`fastboot` (Linux, macOS, or Windows 11 with WSL), a USB-C data cable, and several hours. Flashing a release does not
require building from source.

| Model | Sold in | Status |
|---|---|---|
| CPH2417 | North America | Tested on one unit (8 GB RAM, 128 GB storage) |
| CPH2415 | Europe and other global markets | Untested. Firmware differs from CPH2417 (mostly modem files); extraction requires `--accept-other-build` |
| CPH2413 | India | Untested. Same modem as CPH2417; 3 re-signed GPU and video files differ; extraction requires `--accept-other-build` |
| PGP110 | China (OnePlus Ace Pro) | Not supported |

Full step-by-step instructions, including setup screenshots, are in **[docs/INSTALL.md](docs/INSTALL.md)**. To run the
procedure with an AI coding agent (Claude Code, Codex, Gemini CLI, OpenCode), open the agent in this repository and
instruct it to follow **[INSTALL-FOR-AGENTS.md](INSTALL-FOR-AGENTS.md)**; it runs read-only checks, displays each
command, and asks for confirmation before any write operation. Summary:

0. **Check the OxygenOS build first** (Settings > About device > Version). On OxygenOS 15 build 1201 or later,
   OnePlus blocks rollback to OxygenOS 12, which prevents bootloader unlock: stop here
   ([docs/INSTALL.md](docs/INSTALL.md#can-your-phone-go-back)).
1. Back up user data, then roll back to OxygenOS 12 (A.09) with OnePlus's rollback package. **Wipes the phone.**
2. Unlock the bootloader: `fastboot flashing unlock`. **Wipes the phone.**
3. Back up all partitions while OxygenOS 12 is running. Per-device partitions cannot be regenerated.
4. Prepare both slots: `tools/prepare-slots.sh --vbmeta <your backup>/vbmeta_a.img` (dry run first, then `--run`).
5. Download the [latest release](https://github.com/michaeljoiner/Weirdfish/releases) and verify `SHA256SUMS`.
6. Flash the release: `tools/flash-all --release <folder>`, or run the manual `fastboot` commands in
   [docs/INSTALL.md](docs/INSTALL.md), section 9.1. **Wipes the phone.**
7. First boot: the device copies its own firmware from stock partitions, reboots once automatically, and starts setup.

**Never flash `persist`, `modemst1`, `modemst2`, `fsg` or `oplusreserve*` with anything except a backup from the same
phone, and never relock the bootloader on a modified phone.** Either action can leave the device unbootable.

Release images contain no Qualcomm or OnePlus firmware; each phone copies its own on first boot
([docs/FIRMWARE.md](docs/FIRMWARE.md)). Each release includes the compressed root image, `boot` and `vendor_boot`
images, `SHA256SUMS`, and the corresponding GPL/LGPL source archive ([docs/RELEASES.md](docs/RELEASES.md)).

Returning to stock Android from a partition backup is documented in [docs/INSTALL.md](docs/INSTALL.md), section 13
(tested once on the development phone).

## Build from source

Image builds have been run only on Apple Silicon macOS with Docker; arm64 Linux is untested. Summary:

```sh
docker build -t ovaltine-build docker/                            # build container
docker volume create ovaltine-kbuild                              # kernel tree: docs/INSTALL.md 8.1
tools/firmware/stage-firmware.sh none tmp/fw-stage                # redistributable firmware only
INITRAMFS_FIRMWARE="$PWD/tmp/fw-stage/initramfs/firmware" ./build.sh   # kernel, boot and vendor_boot
rootfs/release.sh --dry-run                                       # must report 0 blocking
PHONE_USER=user OWNER_FIRMWARE=none rootfs/release.sh --build      # root image
```

Device-specific packages (Hyprland, libcamera, sensor and modem stack) are not shipped as binaries in this repository:
build them first from `packages/` with `makepkg` on aarch64 Arch Linux. Complete build instructions and QEMU testing
via `tools/release/emulate` are in [docs/INSTALL.md](docs/INSTALL.md), section 8.

Unit tests: `bash tools/test-all.sh` (Linux or WSL with Node 20+, Python 3 with GObject, D-Bus and rsync; no phone
required). CI runs the same suite on pull requests.

## Porting to another phone

Components independent of the 10T include the phone shell and apps, agents and undo, the on-screen keyboard, the image
build scripts, rollback, and the on-device firmware extraction installer. Components tied to the 10T include the
kernel patches, device tree, firmware manifest, sensors, audio and camera tuning.
**[docs/PORTING.md](docs/PORTING.md)** categorises each component and documents how to reuse it.

## Repository layout

| Folder | Contents |
|---|---|
| [`phone-seed/`](phone-seed/) | Phone shell, built-in apps and on-device documentation (installed to `~/phone`) |
| [`kernel/`](kernel/) | Kernel patches, device tree, config and boot image build |
| [`initramfs/`](initramfs/) | Early boot: rollback, Volume Up check, boot splash |
| [`rootfs/`](rootfs/) | Root image build, system overlay (services and config) and release script |
| [`packages/`](packages/) | PKGBUILDs and patches for packages rebuilt for the phone |
| [`tools/`](tools/) | Host tools for install, flashing, firmware, release checks and tests |
| [`keyboard/`](keyboard/) | On-screen keyboard (layouts, prediction, glide typing) |
| [`docs/`](docs/) | Install, firmware, hardware, porting, releases and agents documentation |
| [`docker/`](docker/) | Build container definition |
| [`fingerprint/`](fingerprint/) | Fingerprint reader backend |
| [`assistant/`](assistant/) | Voice assistant build scripts and native helpers |
| [`camera-hdrplus/`](camera-hdrplus/), [`camera-zsl/`](camera-zsl/), [`camera-cct/`](camera-cct/), [`camera-pdaf/`](camera-pdaf/) | Camera helpers: HDR+ burst merge, zero shutter lag, colour temperature, phase-detect autofocus |
| [`research/`](research/) | Call voice graph generator |

## Documentation

| Document | Scope |
|---|---|
| [docs/INSTALL.md](docs/INSTALL.md) | Installing from stock OxygenOS and returning to Android |
| [INSTALL-FOR-AGENTS.md](INSTALL-FOR-AGENTS.md) | Install procedure formatted for an AI coding agent |
| [docs/AGENTS.md](docs/AGENTS.md) | On-device agents: sign-in, trust setting, capabilities and limits |
| [docs/FIRMWARE.md](docs/FIRMWARE.md) | Extracting and installing device firmware |
| [docs/RELEASES.md](docs/RELEASES.md) | Release contents and verification steps |
| [docs/HARDWARE.md](docs/HARDWARE.md) | Component-by-component hardware status |
| [docs/PORTING.md](docs/PORTING.md) | 10T-specific versus generic components and reuse instructions |
| [KNOWN-ISSUES.md](KNOWN-ISSUES.md) | Open faults and limitations |
| [ROADMAP.md](ROADMAP.md) | Planned work, including over-the-air updates |
| [CHANGELOG.md](CHANGELOG.md) | Changes between releases |
| [SECURITY.md](SECURITY.md) | Known security limitations and vulnerability reporting |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Reporting issues, submitting patches and repository layout |
| [docs/SIM-TESTING.md](docs/SIM-TESTING.md) | SIM card testing procedure and report format |
| [docs/README.md](docs/README.md) | Index of remaining documentation |
| [phone-seed/docs/](phone-seed/docs/) | On-phone guides: shell, apps, API, mods and hardware notes |

## How this is built

Large portions of the code and documentation were written with AI coding agents working on the development phone over
SSH. Hardware claims reflect tests on that phone with recorded dates; untested paths are marked UNTESTED. Corrections
can be submitted via [CONTRIBUTING.md](CONTRIBUTING.md).

## Credits

Weirdfish builds on the following upstream projects and communities:

- **Kernel**: the SM8450 mainline tree [japq7s/linux-sm8450-mainline](https://github.com/japq7s/linux-sm8450-mainline)
  (branch `senna-7.3`), based on mainline Linux and linux-arm-msm work. The camera C-PHY series by David Heidelberg
  and a follow-up patch by George Neacsu are carried as posted to the kernel mailing lists
  ([kernel/patches/README.md](kernel/patches/README.md)).
- **Graphics**: Mesa freedreno and turnip drivers for Adreno GPUs.
- **Qualcomm userspace**: `rmtfs`, `qrtr` and `tqftpserv` from linux-msm; `hexagonrpcd` and `libssc` from the
  postmarketOS community (renamed Nura in September 2026, [nura.eco](https://nura.eco)), which maintains mainline
  Qualcomm device documentation.
- **System**: Arch Linux ARM, Hyprland, libcamera, PipeWire, systemd, btrfs and snapper.
- **Apps and compatibility**: Waydroid and LineageOS, Flatpak and Bazaar, FEX and Proton, Chromium.
- **Voice**: sherpa-onnx with NVIDIA's Parakeet model, whisper.cpp, and Kyutai's Pocket TTS.

Third-party licence notices are listed in [NOTICE](NOTICE).

## Licence

[LICENSE](LICENSE): project code is MIT; kernel changes are GPL-2.0-only; changes to third-party packages carry those
packages' licences. [NOTICE](NOTICE) lists third-party components, and [docs/SOURCE.md](docs/SOURCE.md) describes
where the corresponding GPL and LGPL source archive for each image is published. Device firmware belongs to Qualcomm
and OnePlus, is not covered by these licences, and is not included in this repository or in release images.

## Support and security

There is no support channel outside the [issue tracker](https://github.com/michaeljoiner/Weirdfish/issues), and no
guarantee of responses or fixes. Issue forms are provided for bug reports, install reports and cellular test reports.
Report security vulnerabilities privately rather than in public issues: [SECURITY.md](SECURITY.md).

Weirdfish is not affiliated with or endorsed by OnePlus, Oppo, Qualcomm or Arch Linux ARM.
