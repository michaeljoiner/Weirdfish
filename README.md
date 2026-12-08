# Weirdfish

**Linux for the OnePlus 10T**: a mainline Linux 7.3 kernel with this project's patches, Arch Linux ARM, and a
touch-first phone shell on Hyprland, with AI agents you can turn on to change the phone for you.

Developer preview, release 8.2. It runs every day on one phone, the developer's CPH2417. **No phone call has ever been
made on it with a SIM, and it refuses emergency numbers on purpose. Never rely on it to call for help.**

![Linux 7.3-rc7](https://img.shields.io/badge/kernel-Linux%207.3--rc7-informational)
![Arch Linux ARM](https://img.shields.io/badge/userland-Arch%20Linux%20ARM-1793d1)
![Hyprland 0.56](https://img.shields.io/badge/compositor-Hyprland%200.56-58e1ff)
![Licence MIT and GPL-2.0](https://img.shields.io/badge/licence-MIT%20%2B%20GPL--2.0-lightgrey)

<p align="center"><img src="docs/media/hero.jpg" alt="The Weirdfish home screen on a OnePlus 10T over the Windows XP Bliss wallpaper: app icons for Instagram, X, YouTube, Gmail, Google Maps, Terminal, Files, Settings, Agents, Calendar, Clock, Messages, Notes, Photos, Weather and more" width="360"></p>

**[Install](#install)** · **[Screenshots](#screenshots)** · **[What works](#what-works)** ·
**[Agents](docs/AGENTS.md)** · **[Build](#build-from-source)** · **[Porting](docs/PORTING.md)** ·
**[Layout](#repository-layout)** · **[Licence](#licence)**

> [!WARNING]
> **Weirdfish is an experimental, early operating system. Read this before you go further.**
>
> - **No emergency calls, and no proven phone calls.** Calls, mobile data and SMS have never been tried with a SIM
>   ([docs/SIM-TESTING.md](docs/SIM-TESTING.md) says how to try).
> - **One phone.** It has never been installed on a second 10T. The 8.2 files published here were flashed to the
>   development phone on 2026-12-05 and set up on it; see [docs/INSTALL.md](docs/INSTALL.md), section 16, for what
>   was and was not checked.
> - **It likely has security problems**, known and unknown. The bootloader stays unlocked (no verified boot), your
>   data is not encrypted, and AI agents can act as root once you turn them on ([SECURITY.md](SECURITY.md)).
> - **You can lose data or brick the phone.** The install wipes the phone more than once and writes partitions the
>   phone needs to boot. Unlocking can affect your warranty, and banking apps refuse unlocked phones.
> - **No warranty of any kind** ([LICENSE](LICENSE)). Don't make it your only phone.

## What it is

A phone is a small Linux computer that you are not allowed to use as one. Weirdfish turns the 10T back into an
ordinary Linux machine: a real package manager, a terminal, systemd, a root account you control, and a kernel built
from upstream Linux rather than a vendor fork frozen years ago.

On top sits a phone shell built for touch: a home screen with pages, folders and widgets, a lock screen, notifications
and quick settings, gestures, and its own apps (Camera, Photos, Files, Notes, Clock, Calendar, Weather, Messages and
more). Android apps run in Waydroid, Linux apps come from Flathub, and Chromium is the browser.

The shell has AI agents at its centre, if you want them. You ask one, by typing or by voice, to change the phone,
write an app, or do something in an app for you. Every change it makes is a btrfs snapshot you can undo. Agents are
off until you sign one in to an account of your own, and the phone works fully without them
([docs/AGENTS.md](docs/AGENTS.md)).

The codename for the phone, and for most file names, is `ovaltine`; Weirdfish is the name of the system.

## Screenshots

From the development phone. The Wi-Fi name, the agent's past chats and the last photo's thumbnail are blurred;
nothing else personal is on screen ([docs/media/README.md](docs/media/README.md) says how each was checked). The
widgets and the agent's Done row are in the source here and come with the next release; the rest is in 8.2.

| | | |
|---|---|---|
| <img src="docs/media/themes.jpg" alt="Home screen with the glass icon style over the water live wallpaper" width="240"> | <img src="docs/media/widgets.jpg" alt="The Widgets sheet: Weather, Clock, Battery, Up next, Note and Now playing widgets, each in small, medium or large" width="240"> | <img src="docs/media/shade.jpg" alt="Notification shade with quick tiles, a media card playing a demo track and a demo reminder; the Wi-Fi name is blurred" width="240"> |
| Themes, icon styles, live wallpapers | Home screen widgets | The notification shade |
| <img src="docs/media/camera.jpg" alt="The Camera app: flash, night, timer, aspect ratio and white balance buttons, macro, 0.6x, 1x and 2x lenses, Video, Photo and Scan" width="240"> | <img src="docs/media/settings.jpg" alt="Settings: Agents 3 of 5 signed in, Wi-Fi with the network name blurred, Cellular No SIM, Bluetooth, Location, Notifications, Sound, Focus, Alarms, Haptics, Security, Emergency, Privacy" width="240"> | <img src="docs/media/agents.jpg" alt="The Agents app: an Ask anything box with provider Claude Code, model opus and effort Default; recent chats blurred" width="240"> |
| Camera: four lenses, 4K30 video | Settings | The Agents app |
| <img src="docs/media/agent-browser.jpg" alt="Chromium on the OnePlus 10T Wikipedia page, with the agent's pointer and its status pill at the bottom reading Thinking" width="240"> | <img src="docs/media/agent-done.jpg" alt="An agent chat: a request for a Christmas live wallpaper, the agent's summary, and a green Done row" width="240"> | <img src="docs/media/agent-undo.jpg" alt="An agent session in the Agents app, its summary of the change, 9 files changed and an Undo button" width="240"> |
| An agent using Chromium like a person | Done: what it did, and what it didn't check | What changed, and one-tap Undo |
| <img src="docs/media/voice.jpg" alt="Voice assistant answer card over the home screen, answering why mainline Linux on a phone is good" width="240"> | <img src="docs/media/mod-neon.jpg" alt="The home screen restyled into a neon HUD by an agent, with glowing icon frames and a cyan status bar" width="240"> | <img src="docs/media/app-built.jpg" alt="Focus Timer, an app the agent built on the phone, showing 25:00 with Start, Pause and Reset buttons" width="240"> |
| The voice assistant | A mod: the home screen restyled on request | An app an agent built and tested on the phone |

The first-boot setup, page by page, is in [docs/INSTALL.md](docs/INSTALL.md), section 10.

**Video:** [`weirdfish-showcase.mp4`](https://github.com/michaeljoiner/Weirdfish/releases/download/v8.2/weirdfish-showcase.mp4)
(1 min 49 s, vertical, 60 fps, no sound, 12 MB), attached to the 8.2 release. A screen recording from the developer's
phone: the lock screen and media card, the home screen pages and App Library, quick settings, live wallpapers and icon
styles, the on-screen keyboard, Chromium with picture-in-picture, the app switcher, an agent adding a reminder on its
own, Ask from search, and Settings.

## What works

**works** means it does the job about as well as stock; **partial** means usable with gaps you will notice;
**untested** means the software is there and nobody has tried it with real hardware or a real SIM. Part by part:
[docs/HARDWARE.md](docs/HARDWARE.md). Open faults: [KNOWN-ISSUES.md](KNOWN-ISSUES.md).

| Feature | Status |
|---|---|
| Emergency calls | refused on purpose |
| Phone calls and VoLTE | untested (call sound passed a loopback test on a simulated call; never tried with a SIM) |
| Mobile data, SMS and MMS | untested (never tried with a SIM) |
| Display at 60 to 120 Hz, touch, brightness, rotation | works |
| GPU: OpenGL 4.6 and Vulkan 1.4 (Mesa freedreno and turnip) | works |
| Wi-Fi; Bluetooth radio | works (Bluetooth audio untested) |
| Speakers, earpiece, two microphones | partial (speakers held 6 dB below full, no speaker protection yet) |
| All four cameras: 12 MP photos, 4K30 video with hardware H.264 and stereo sound | partial (slow autofocus, no stabilisation, colour tuned on one phone) |
| Fingerprint (under-display reader): enrol, unlock | works on the developer's phone (calibrated on one phone only) |
| Sensors: accelerometer, compass, light, proximity, gyroscope | works (gyroscope reaches games only) |
| Deep sleep, charging (USB PD at about 17 W), battery readout | works (no SuperVOOC fast charging) |
| GPS | partial (indoor fix seen; outdoor timing not measured) |
| NFC | partial (chip detected, no real tag read yet) |
| Home screen, lock screen, notifications, quick settings, gestures | works |
| Home screen widgets | works (in the source; next release) |
| First-boot setup: password, passcode, fingerprint, Wi-Fi, agents, apps, sites | works (walked on the development phone with the 8.2 image, 2026-12-05) |
| Lock screen: passcode or password, fingerprint, a real Wayland session lock; an editor for its clock, widgets and corner actions; media cards | works |
| Built-in apps: Camera, Photos, Files, Notes, Clock, Calendar, Weather, Player, Recorder, Calculator, Messages | works, some partial |
| Chromium as the browser, with hardware video decode | works |
| Picture-in-picture for web videos | works (it doesn't come back by itself after the screen locks and unlocks) |
| Website notifications, with web push while the browser sleeps | partial (push seen on the phone; Home badges not yet seen on screen) |
| Android apps in Waydroid, with GPU and network | works (no Play Integrity, so most banking apps fail) |
| Flatpak apps through the Bazaar app store | works |
| Steam (native arm64 client; x86 games through FEX and Proton) | partial, light games only |
| Agents: Claude Code, OpenCode Go, OpenRouter, Gemini (Antigravity), Codex, with your own accounts | works (OpenRouter not yet tried with a real key) |
| Agents that use the phone like a person, with a visible pointer and Stop | works |
| Undo of an agent's turn, including settings and apps it changed | works |
| Voice: wake word, offline dictation, spoken answers | works |
| Mods: personal changes to the look or behaviour, switched on and off in one place | works |
| Automatic rollback after three failed boots; Volume Up at power-on rolls back by hand | works |

## Install

You need a OnePlus 10T you can afford to lose, a computer with `adb` and `fastboot` (Linux, a Mac, or Windows 11
with WSL), a USB-C cable and a few hours. You don't build anything: you flash a release.

| Model | Sold in | Status |
|---|---|---|
| CPH2417 | North America | Tested on one phone (8 GB RAM, 128 GB storage) |
| CPH2415 | Europe and other global markets | Untested. Its firmware differs from the CPH2417's (mostly modem files), so extraction needs `--accept-other-build` |
| CPH2413 | India | Untested. Same modem as the CPH2417; 3 re-signed GPU and video files differ |
| PGP110 | China (OnePlus Ace Pro) | Not supported |

**[docs/INSTALL.md](docs/INSTALL.md) is the full guide**, step by step from a stock phone, with pictures of every
setup page. If you use an AI coding agent (Claude Code, Codex, Gemini CLI, OpenCode), open it in this repository and
ask it to follow **[INSTALL-FOR-AGENTS.md](INSTALL-FOR-AGENTS.md)**: it runs the checks, shows each command, and asks
before anything that writes the phone. The short version:

0. **Check your OxygenOS build first** (Settings > About device > Version). On OxygenOS 15 build 1201 or later,
   OnePlus blocks going back to the old OxygenOS the unlock needs: stop here
   ([docs/INSTALL.md](docs/INSTALL.md#can-your-phone-go-back)).
1. Back up your own data, then roll the phone back to OxygenOS 12 (A.09) with OnePlus's package. **Wipes the phone.**
2. Unlock the bootloader: `fastboot flashing unlock`. **Wipes the phone.**
3. Back up every partition while OxygenOS 12 still runs. Some are unique to your phone and can't be replaced.
4. Prepare both slots: `tools/prepare-slots.sh --vbmeta <your backup>/vbmeta_a.img` (dry run first, then `--run`).
5. Download the [latest release](https://github.com/michaeljoiner/Weirdfish/releases) and check its `SHA256SUMS`.
6. Flash it: `tools/flash-all --release <folder>`, or the plain `fastboot` commands in
   [docs/INSTALL.md](docs/INSTALL.md), section 9.1. **Wipes the phone.**
7. First boot: the phone copies its own firmware from its stock partitions, restarts once, then walks you through
   setup.

**Never flash anything to `persist`, `modemst1`, `modemst2`, `fsg` or `oplusreserve*` except your own backup of the
same phone, and never relock the bootloader on a modified phone.** Both are ways to brick it.

The image contains no Qualcomm or OnePlus firmware. Each phone supplies its own on the first boot
([docs/FIRMWARE.md](docs/FIRMWARE.md)). Each release has the compressed root image, the two boot images, a
`SHA256SUMS` file and the GPL source for exactly that build ([docs/RELEASES.md](docs/RELEASES.md)).

Going back to Android works from your partition backup: [docs/INSTALL.md](docs/INSTALL.md), section 13 (done once,
on the development phone).

## Build from source

Building an image is harder than flashing one, and has been done only on an Apple silicon Mac with Docker (arm64
Linux should work but is untried). In short:

```sh
docker build -t ovaltine-build docker/                            # the build container
docker volume create ovaltine-kbuild                              # kernel tree: docs/INSTALL.md 8.1
tools/firmware/stage-firmware.sh none tmp/fw-stage                # redistributable firmware only
INITRAMFS_FIRMWARE="$PWD/tmp/fw-stage/initramfs/firmware" ./build.sh   # kernel, boot and vendor_boot
rootfs/release.sh --dry-run                                       # must report 0 blocking
PHONE_USER=user OWNER_FIRMWARE=none rootfs/release.sh --build      # the root image
```

The packages built for this phone (Hyprland, libcamera, the sensor and modem stack) are not prebuilt in the
repository: build them first from `packages/` with `makepkg` on aarch64 Arch Linux. The full steps, and
`tools/release/emulate` to try an image in QEMU before you flash it, are in [docs/INSTALL.md](docs/INSTALL.md),
section 8.

Tests: `bash tools/test-all.sh` (Linux or WSL with Node 20+, Python 3 with GObject, D-Bus and rsync; no phone
needed). CI runs the same on every pull request.

## Porting to another phone

Most of Weirdfish is not tied to the 10T: the phone shell and its apps, the agents and undo, the on-screen keyboard,
the image build, rollback, and the "read the firmware from the phone, never ship it" installer. The kernel, device
tree, firmware list, sensors, audio and camera tuning are. **[docs/PORTING.md](docs/PORTING.md)** sorts every part
into one or the other and says how to reuse each.

## Repository layout

| Folder | What is in it |
|---|---|
| [`phone-seed/`](phone-seed/) | The phone shell, its apps and the on-phone docs. Becomes `~/phone` on the phone |
| [`kernel/`](kernel/) | Kernel patches, device tree, config and the boot image build |
| [`initramfs/`](initramfs/) | Early boot: rollback, the Volume Up check, the boot splash |
| [`rootfs/`](rootfs/) | The root image build, its overlay (system services and config) and the release script |
| [`packages/`](packages/) | PKGBUILDs and patches for packages rebuilt for the phone |
| [`tools/`](tools/) | Install, flash, firmware, release and test tools |
| [`keyboard/`](keyboard/) | The on-screen keyboard (layouts, prediction, glide) |
| [`docs/`](docs/) | Install, firmware, hardware, porting, releases, agents |
| [`docker/`](docker/) | The build container |
| [`fingerprint/`](fingerprint/) | The fingerprint reader's backend |
| [`assistant/`](assistant/) | The voice assistant's build |
| [`camera-hdrplus/`](camera-hdrplus/), [`camera-zsl/`](camera-zsl/), [`camera-cct/`](camera-cct/), [`camera-pdaf/`](camera-pdaf/) | The camera's helpers: HDR+ merge, zero shutter lag, colour temperature, phase-detect focus |
| [`research/`](research/) | The call voice image generator |

## Documentation

| Document | What it covers |
|---|---|
| [docs/INSTALL.md](docs/INSTALL.md) | From a stock 10T to a running Weirdfish, and back |
| [INSTALL-FOR-AGENTS.md](INSTALL-FOR-AGENTS.md) | The install, written for an AI coding agent to walk you through |
| [docs/AGENTS.md](docs/AGENTS.md) | Agents on the phone: sign-in, the trust setting, what they can and can't do |
| [docs/FIRMWARE.md](docs/FIRMWARE.md) | Getting your own phone's firmware onto the image |
| [docs/RELEASES.md](docs/RELEASES.md) | What a release contains and how to check it |
| [docs/HARDWARE.md](docs/HARDWARE.md) | Part-by-part hardware status |
| [docs/PORTING.md](docs/PORTING.md) | What is 10T-specific, what is generic, and how to reuse it |
| [KNOWN-ISSUES.md](KNOWN-ISSUES.md) | What is broken or risky today |
| [ROADMAP.md](ROADMAP.md) | What comes next, including over-the-air updates |
| [CHANGELOG.md](CHANGELOG.md) | Changes between releases |
| [SECURITY.md](SECURITY.md) | Known weak points and how to report a problem |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Reports, patches, and where things are |
| [docs/SIM-TESTING.md](docs/SIM-TESTING.md) | Trying a SIM card and reporting what happens |
| [docs/README.md](docs/README.md) | Every other document |
| [phone-seed/docs/](phone-seed/docs/) | The on-phone guides: shell, apps, API, mods, hardware notes |

## How this is built

Much of the code and documentation here was written with AI coding agents, working on the one development phone
over SSH. Every hardware claim in these docs comes from a test on that phone, with the date it was measured, and
anything that has not run on a phone is marked UNTESTED. Corrections are welcome
([CONTRIBUTING.md](CONTRIBUTING.md)).

## Credits

Weirdfish stands on other people's work, above all the volunteers who bring Qualcomm phones to mainline Linux.

- **Kernel**: the SM8450 mainline tree [japq7s/linux-sm8450-mainline](https://github.com/japq7s/linux-sm8450-mainline)
  (branch `senna-7.3`), which builds on mainline Linux and the work of the linux-arm-msm community. The camera
  C-PHY series by David Heidelberg and a follow-up by George Neacsu are carried as posted to the kernel mailing lists
  ([kernel/patches/README.md](kernel/patches/README.md)).
- **Graphics**: Mesa's freedreno and turnip drivers for the Adreno GPU.
- **Qualcomm userspace**: `rmtfs`, `qrtr` and `tqftpserv` from the linux-msm project; `hexagonrpcd` and `libssc` from
  the postmarketOS community (renamed Nura in September 2026, [nura.eco](https://nura.eco)), which also documents
  many of the devices this port learned from.
- **System**: Arch Linux ARM, Hyprland, libcamera, PipeWire, systemd, btrfs and snapper.
- **Apps and compatibility**: Waydroid and LineageOS, Flatpak and Bazaar, FEX and Proton, Chromium.
- **Voice**: sherpa-onnx with NVIDIA's Parakeet model, whisper.cpp, and Kyutai's Pocket TTS.

Full licence notes for everything shipped are in [NOTICE](NOTICE).

## Licence

[LICENSE](LICENSE): this project's own code is MIT; kernel changes are GPL-2.0-only; changes to other packages carry
those packages' licences. [NOTICE](NOTICE) lists third-party parts, and [docs/SOURCE.md](docs/SOURCE.md) says where
the GPL and LGPL source for each image is. The phone's firmware belongs to Qualcomm and OnePlus, is not covered by any
of these licences, and is not in this repository or in the release image.

## Support and security

There is no support channel beyond the [issue tracker](https://github.com/michaeljoiner/Weirdfish/issues), and no
promise of answers or fixes. Bug reports and install reports have their own forms there. Report security problems
privately, not in public issues: [SECURITY.md](SECURITY.md).

Weirdfish is not affiliated with or endorsed by OnePlus, Oppo, Qualcomm or Arch Linux ARM.
