# Porting Weirdfish to another phone

Weirdfish runs on one phone, the OnePlus 10T (codename `ovaltine`, Snapdragon 8+ Gen 1, SM8475). Nobody has ported it
to another device yet. This note says which parts are tied to the 10T and which should carry over, so you can judge
how much work a port would be before you start.

The short answer: the user-facing system (shell, apps, agents, image build, rollback) is mostly generic Linux. The
kernel, device tree, firmware handling, sensors, audio, cameras and flashing are tied to the 10T and its SoC.

## What a target phone needs

- A bootloader you can unlock, and a way to boot your own kernel (fastboot `boot`/`flash` on Qualcomm phones).
- Mainline Linux support for the SoC, or a close relative. Weirdfish's kernel is a mainline tree for SM8450/SM8475
  (`japq7s/linux-sm8450-mainline`, branch `senna-7.3`) plus this project's patches. A phone on another Qualcomm SoC
  with good mainline support starts from a similar place. The device wiki of postmarketOS (renamed Nura in
  September 2026, [wiki.nura.eco](https://wiki.nura.eco)) tracks the state of each.
- An arm64 CPU, since the userland is Arch Linux ARM aarch64.
- A GPU with an open Mesa driver (freedreno on Adreno). The shell and Hyprland assume working OpenGL ES.

## Tied to the 10T

| Part | Where | Notes |
|---|---|---|
| Device tree | `kernel/dts/sm8475-oneplus-ovaltine*.dts*` | Panel, touch, audio, cameras, sensors, battery, thermal, modem, NFC. A new phone needs its own |
| Kernel patches | `kernel/patches/` (about 170) | A mix: SoC support for SM8450/SM8475 (GPU, camera, video, audio, power), drivers for the 10T's parts (BOE panel, haptics, charger, fingerprint), and fixes. Many SoC patches help any SM8450/SM8475 phone; the device ones don't |
| Kernel config and command line | `kernel/ovaltine.config`, `kernel/cmdline` | Mostly SoC-level; trim and rename for a new device |
| Built-in drivers | `kernel/src/` | Small drivers built into the kernel for 10T parts |
| Partition layout and boot images | `tools/flash-all`, `tools/sync-slot-b.sh`, `kernel/build-in-container.sh` | Assumes the 10T's A/B slots, `boot` plus `vendor_boot`, and `userdata` as the Linux root |
| Firmware list | `tools/firmware/manifest.tsv`, `extract-firmware.sh`, `fw-helper.sh`, `install-firmware` | Paths and hashes are the 10T's OxygenOS 12 files. The mechanism (read the phone's own partitions, check, install) carries over; the list doesn't |
| Sensors | `rootfs/qcom-share/sm8475/`, `ovaltine-sensor-registry`, `packages/libssc`, `packages/hexagonrpcd` | Qualcomm's sensor hub on the sensor DSP, with the 10T's sensor registry and calibration |
| Audio | `kernel/dts/*-audio.dtsi`, `rootfs/overlay/usr/share/alsa/ucm2/OnePlus/` | Codec, amplifiers and DSP topology for this phone |
| Cameras | `kernel/dts/*camera*.dtsi`, `packages/libcamera`, `camera-*` | Sensor drivers and tuning for the 10T's four cameras |
| Modem | `kernel/dts/*-modem.dtsi`, `packages/rmtfs`, `packages/qrtr`, `packages/tqftpserv` | Generic Qualcomm modem tools, configured for this phone |
| Device services | `rootfs/overlay/etc/systemd/system/ovaltine-*` | Bluetooth address, cameras, display boot, power key, reset reason, splash, Wi-Fi watchdog, first-boot firmware |
| Boot screen | `initramfs/splash/` | Generic code; the image is sized for the 10T's 1080x2412 panel |

## Generic, or close to it

| Part | Where | Notes |
|---|---|---|
| Shell and apps | `phone-seed/` | A web-based shell and web apps served by a local Node server, on Hyprland. Screen size and scale come from the compositor. Hardware features go through the server's API, so a missing part shows as missing rather than breaking the shell |
| Agents, mods, undo | `phone-seed/shell/`, `phone-seed/docs/` | Plain Linux: CLIs, snapper snapshots on btrfs, a git repository |
| On-screen keyboard | `keyboard/` | Independent of the device |
| Early boot and rollback | `initramfs/init`, `initramfs/src` | Btrfs snapshot rollback and the Volume Up check are generic; the key codes and USB gadget setup may need small changes |
| Image build | `rootfs/build-rootfs.sh`, `rootfs/release.sh`, `docker/` | Arch Linux ARM in a container. Device names and package lists are the parts to change |
| Root privileges for agents | `rootfs/overlay/usr/local/bin/phone-sudo` and its policy | Generic, though the refused-device list names 10T partitions |
| Packages | `packages/hyprland`, `gtk2`, `libjxl0.12-compat`, `steam` | Rebuilt for aarch64; not tied to the phone |

## Reusing a part without a whole port

Each part below can be lifted out on its own. Our own code is MIT, so you can take it into another project with the
licence notice; kernel patches are GPL-2.0-only ([LICENSE](../LICENSE), [NOTICE](../NOTICE)).

### The phone shell and its apps (`phone-seed/`)

The shell is a Node server (`shell/server.mjs`, the `/api/*` routes in
[phone-seed/docs/API.md](../phone-seed/docs/API.md)), a home page in a WebKitGTK window (`shell/phone-shell.py`),
a Wayland session lock (`shell/phone-locker.py`) and web apps in `apps/`, on a Hyprland session. On the phone it is
a git repository at `~/phone`, run by the user units in `phone-seed/systemd/`.

To run it on another Linux phone:

1. Copy `phone-seed/` to `~/phone` and start a git repository there (agents commit to it, and undo uses it).
2. Install what it needs: the package lists the image is built from are in `rootfs/manifest/` (Hyprland, Node,
   Python with GObject and WebKitGTK, Chromium, PipeWire, NetworkManager, snapper on btrfs for undo).
3. Link and enable the user units the way `rootfs/build-rootfs.sh` does (search it for `enable_user_unit`), and start
   Hyprland with `phone-seed/hypr/hyprland.lua`. `hypr/display.lua` holds the 10T's panel; change it for your screen.
4. Copy the system helpers it calls from `rootfs/overlay/usr/local/bin/` (`phone-sudo` and its policy for agents,
   `phone-touch`, `phone-wayland-wait` and the others the units name).

Screen size and scale come from the compositor, and hardware goes through the server's API, so a part your phone
lacks shows as missing rather than breaking the shell. `tools/release/emulate` runs a whole built image in QEMU,
which is the quickest way to see the shell away from the 10T. `bash tools/test-all.sh shell` runs its tests.

### The agents, mods and undo

The agent layer is plain Linux and moves with the shell: `phone-seed/AGENTS.md` (the instructions every agent reads),
the guides in `phone-seed/docs/`, `phone-sudo` and its refuse list (`rootfs/overlay/usr/local/bin/phone-sudo`), the
per-turn snapper snapshots (`shell/agents.mjs`) and mods ([phone-seed/docs/MODS.md](../phone-seed/docs/MODS.md)).
Edit the refused-device list in `phone-sudo`'s policy for your phone's partition names, and the hardware section of
`AGENTS.md` for what your phone can do.

### Kernel patches for another SM8450 or SM8475 phone

Many of the patches in `kernel/patches/` are SoC work (GPU, display, camera, video, audio, power, Wi-Fi) that any
phone on these chips can use. [kernel/patches/README.md](../kernel/patches/README.md) says where they came from. The
ones that name the 10T's parts (the BOE RM692E5 panel, the haptics, the charger, the fingerprint reader, the touch
controller) and the `kernel/dts/sm8475-oneplus-ovaltine*` device tree are this phone's. Patches carried from the
mailing lists keep their authors and links.

### Firmware without redistributing it (`tools/firmware/`)

The installer never ships the phone's proprietary files. `manifest.tsv` lists every file with its sha256, its class
(`oem`: read from the phone's own partitions; `redist` and `port`: shipped) and its source partition.
`extract-firmware.sh` reads them from a running phone over adb, `install-firmware` does the same on the phone at
first boot, and both refuse a file whose hash differs. For another phone, write its manifest from its stock firmware
and keep the scripts.

### Install and recovery tools (`tools/`)

`prepare-slots.sh` (vbmeta and dtbo on both slots), `flash-all --release` (check, unpack and flash a release),
`back-to-android` and `wsl-attach` (hand a phone to WSL by USB id) are written for A/B Qualcomm phones with fastboot.
Each checks the fastboot product (`taro`) and the model before it writes anything: change those checks and the
partition names for your phone, and keep the dry-run-first habit. Their tests (`tools/test-*.sh`) run against a fake
`fastboot`.

### Early boot and rollback (`initramfs/`)

`initramfs/init` boots a btrfs root, rolls back to the last good snapshot after three failed boots, and rolls back
at once when Volume Up is held. The key codes, the USB gadget and the boot splash size (1080x2412,
`initramfs/make-splash`) are the parts to change.

### The image build (`rootfs/`, `docker/`)

`rootfs/build-rootfs.sh` makes an Arch Linux ARM btrfs image in a container: it installs `rootfs/manifest/` packages,
the `rootfs/overlay/` files and `phone-seed`, and enables the units. `rootfs/release.sh` wraps it with the release
checks (no firmware, no development keys, kernel modules present). Device names and package lists are the parts to
change.

### The keyboard (`keyboard/`)

An on-screen keyboard with layouts, word prediction and glide typing, independent of the device
([keyboard/README.md](../keyboard/README.md)).

## Where to start

1. Get a mainline kernel booting on the new phone with a serial or USB console, using the usual postmarketOS (Nura)
   style bring-up for that SoC. Nothing from this repository is needed for that step.
2. Write the device tree for display, touch, USB and storage. Add `kernel/dts/` and `kernel/patches/` entries in the
   same pattern, under a new codename.
3. Adapt `tools/flash-all` and the boot image build (`kernel/build-in-container.sh`) to the phone's partitions.
4. Build a root image with the shell and boot to the home screen. At that point most of Weirdfish works.
5. Then the hardware one part at a time: Wi-Fi, audio, sensors, modem, cameras. Write a firmware manifest for the
   phone's own files with the same rule: read them from the phone, never redistribute them.

Renaming: `ovaltine` appears in file names, unit names and paths throughout. A port can keep those names at first
and rename later.

If you start a port, open an issue so others can find it. There is no plan yet for how several devices would share
this repository; that decision can wait until a second device boots.
