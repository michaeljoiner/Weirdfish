# Porting Weirdfish to another phone

Weirdfish currently targets one device: the OnePlus 10T (codename `ovaltine`, Snapdragon 8+ Gen 1, SM8475). It has not
been ported to another device. This document separates 10T-specific components from hardware-independent components to
outline the scope of porting work.

In summary: the userspace system (shell, apps, agents, image build, rollback) is largely generic arm64 Linux. The
kernel, device tree, firmware manifest, sensors, audio, cameras and flashing scripts are specific to the 10T and its
SoC.

## What a target phone needs

- An unlockable bootloader capable of booting a custom kernel (`fastboot boot`/`flash` on Qualcomm devices).
- Mainline Linux support for the SoC or a close variant. Weirdfish uses `japq7s/linux-sm8450-mainline`
  (branch `senna-7.3`) plus project patches. Another Qualcomm SoC with existing mainline support follows a similar
  bring-up process. Device mainline status is tracked on the postmarketOS wiki (renamed Nura in September 2026,
  [wiki.nura.eco](https://wiki.nura.eco)).
- An arm64 CPU (userland is Arch Linux ARM aarch64).
- A GPU with an open-source Mesa driver (such as freedreno for Adreno). The shell and Hyprland require working OpenGL
  ES.

## Tied to the 10T

| Part | Where | Notes |
|---|---|---|
| Device tree | `kernel/dts/sm8475-oneplus-ovaltine*.dts*` | Panel, touch, audio, cameras, sensors, battery, thermal, modem, NFC. A new device requires its own DTS |
| Kernel patches | `kernel/patches/` (about 170) | Combination of SM8450/SM8475 SoC patches (GPU, camera, video, audio, power), 10T component drivers (BOE panel, haptics, charger, fingerprint) and fixes. SoC patches apply to SM8450/SM8475 devices generally; device-specific patches apply only to the 10T |
| Kernel config and command line | `kernel/ovaltine.config`, `kernel/cmdline` | Primarily SoC-level; trim and rename for another device |
| Built-in drivers | `kernel/src/` | Drivers compiled into the kernel for 10T hardware |
| Partition layout and boot images | `tools/flash-all`, `tools/sync-slot-b.sh`, `kernel/build-in-container.sh` | Assumes 10T A/B slots, `boot` + `vendor_boot`, and `userdata` as the Linux root partition |
| Firmware list | `tools/firmware/manifest.tsv`, `extract-firmware.sh`, `fw-helper.sh`, `install-firmware` | Paths and SHA-256 hashes match 10T OxygenOS 12 files. The extraction/verification mechanism is reusable; the manifest is device-specific |
| Sensors | `rootfs/qcom-share/sm8475/`, `ovaltine-sensor-registry`, `packages/libssc`, `packages/hexagonrpcd` | Qualcomm sensor hub on the sensor DSP with 10T sensor registry and calibration |
| Audio | `kernel/dts/*-audio.dtsi`, `rootfs/overlay/usr/share/alsa/ucm2/OnePlus/` | Codec, amplifier and DSP topology for the 10T |
| Cameras | `kernel/dts/*camera*.dtsi`, `packages/libcamera`, `camera-*` | Sensor drivers and tuning for the 10T's four cameras |
| Modem | `kernel/dts/*-modem.dtsi`, `packages/rmtfs`, `packages/qrtr`, `packages/tqftpserv` | Qualcomm modem daemons configured for the 10T |
| Device services | `rootfs/overlay/etc/systemd/system/ovaltine-*` | Bluetooth address, cameras, display boot, power key, reset reason, splash, Wi-Fi watchdog, first-boot firmware |
| Boot screen | `initramfs/splash/` | Rendering code is generic; assets are sized for the 10T's 1080x2412 panel |

## Generic, or close to it

| Part | Where | Notes |
|---|---|---|
| Shell and apps | `phone-seed/` | Web-based shell and web apps served by a local Node server on Hyprland. Screen size and scale come from the compositor. Hardware APIs degrade when a component is absent |
| Agents, mods, undo | `phone-seed/shell/`, `phone-seed/docs/` | Standard Linux components: CLIs, snapper snapshots on btrfs, git repository |
| On-screen keyboard | `keyboard/` | Device-independent |
| Early boot and rollback | `initramfs/init`, `initramfs/src` | Btrfs snapshot rollback and Volume Up trigger are generic; key codes and USB gadget configuration may require adjustment |
| Image build | `rootfs/build-rootfs.sh`, `rootfs/release.sh`, `docker/` | Containerised Arch Linux ARM build; device names and package lists are configurable |
| Root privileges for agents | `rootfs/overlay/usr/local/bin/phone-sudo` and its policy | Generic wrapper; the blocked-device list names 10T partitions |
| Packages | `packages/hyprland`, `gtk2`, `libjxl0.12-compat`, `steam` | Rebuilt for aarch64; not specific to the 10T |

## Reusing a part without a whole port

Each component below can be used independently. Project code is MIT-licensed; kernel patches are GPL-2.0-only
([LICENSE](../LICENSE), [NOTICE](../NOTICE)).

### The phone shell and its apps (`phone-seed/`)

The shell consists of a Node server (`shell/server.mjs`, `/api/*` routes in
[phone-seed/docs/API.md](../phone-seed/docs/API.md)), a home screen in a WebKitGTK window (`shell/phone-shell.py`), a
Wayland session lock (`shell/phone-locker.py`) and web apps in `apps/`, running under Hyprland. On the device it lives
as a git repository at `~/phone`, managed by systemd user units in `phone-seed/systemd/`.

To run it on another Linux phone:

1. Copy `phone-seed/` to `~/phone` and initialise a git repository (used by agents and undo).
2. Install required packages listed in `rootfs/manifest/` (Hyprland, Node, Python with GObject and WebKitGTK, Chromium,
   PipeWire, NetworkManager, snapper on btrfs for undo).
3. Link and enable the user units as in `rootfs/build-rootfs.sh` (search for `enable_user_unit`), and start Hyprland
   with `phone-seed/hypr/hyprland.lua`. Update `hypr/display.lua` for the target panel.
4. Copy referenced system helpers from `rootfs/overlay/usr/local/bin/` (`phone-sudo` and its policy for agents,
   `phone-touch`, `phone-wayland-wait` and other binaries named in the units).

Screen size and scale come from the compositor, and hardware features are accessed through the server API so missing
hardware is reported as unavailable rather than crashing the shell. `tools/release/emulate` boots a built image in QEMU
without 10T hardware. `bash tools/test-all.sh shell` runs the shell test suite.

### The agents, mods and undo

The agent subsystem uses standard Linux primitives and moves with the shell: `phone-seed/AGENTS.md` (agent
instructions), guides in `phone-seed/docs/`, `phone-sudo` and its blocklist (`rootfs/overlay/usr/local/bin/phone-sudo`),
per-turn snapper snapshots (`shell/agents.mjs`) and mods ([phone-seed/docs/MODS.md](../phone-seed/docs/MODS.md)).
Update the blocked partition names in `phone-sudo`'s policy and the hardware section of `AGENTS.md` for the target
device.

### Kernel patches for another SM8450 or SM8475 phone

Many patches in `kernel/patches/` are SoC-level (GPU, display, camera, video, audio, power, Wi-Fi) and applicable to
other SM8450/SM8475 devices. [kernel/patches/README.md](../kernel/patches/README.md) documents patch provenance.
Patches targeting 10T parts (BOE RM692E5 panel, haptics, charger, fingerprint reader, touch controller) and
`kernel/dts/sm8475-oneplus-ovaltine*` are 10T-specific. Patches carried from kernel mailing lists retain original
authors and lore links.

### Firmware without redistributing it (`tools/firmware/`)

The installer ships no proprietary device firmware. `manifest.tsv` lists each file with its SHA-256 hash, category
(`oem`: read from device partitions; `redist` and `port`: shipped) and source partition. `extract-firmware.sh` extracts
files over adb, `install-firmware` extracts them on-device during first boot, and both reject hash mismatches. For
another device, generate a new `manifest.tsv` from its stock firmware and reuse the scripts.

### Install and recovery tools (`tools/`)

`prepare-slots.sh` (`vbmeta` and `dtbo` on both slots), `flash-all --release` (verify, unpack and flash a release),
`back-to-android` and `wsl-attach` (USB passthrough to WSL) target A/B Qualcomm devices with fastboot. Each verifies
fastboot product (`taro`) and device model before writing, and supports dry-run execution. Adjust product checks and
partition names for another device. Unit tests (`tools/test-*.sh`) run against a mock `fastboot`.

### Early boot and rollback (`initramfs/`)

`initramfs/init` mounts a btrfs root, rolls back to the last healthy snapshot after three consecutive failed boots, and
rolls back immediately when Volume Up is held at boot. Key codes, USB gadget setup and splash dimensions (1080x2412 in
`initramfs/make-splash`) are device-specific.

### The image build (`rootfs/`, `docker/`)

`rootfs/build-rootfs.sh` builds an Arch Linux ARM btrfs root image inside a container, installing packages from
`rootfs/manifest/`, copying `rootfs/overlay/` and `phone-seed/`, and enabling units. `rootfs/release.sh` wraps it with
release checks (no OEM firmware, no development keys, kernel modules verified). Device names and package lists are the
main parts to change.

### The keyboard (`keyboard/`)

Device-independent on-screen keyboard with layouts, word prediction and glide typing
([keyboard/README.md](../keyboard/README.md)).

## Where to start

1. Boot a mainline kernel on the target device with a serial or USB console using standard mainline Qualcomm bring-up
   procedures. No files from this repository are required for this step.
2. Author device tree sources for display, touch, USB and storage, adding `kernel/dts/` and `kernel/patches/` entries
   under a new device codename.
3. Update `tools/flash-all` and `kernel/build-in-container.sh` for the target partition layout.
4. Build a root image with the shell and boot to the home screen to exercise the generic userspace components.
5. Bring up remaining hardware subsystems incrementally (Wi-Fi, audio, sensors, modem, cameras) and create a device
   firmware manifest that extracts proprietary files from the device rather than redistributing them.

Naming: `ovaltine` appears in filenames, unit names and paths across the tree and can be retained initially during
bring-up before renaming.

If you begin a port, open an issue to coordinate. Multi-device repository structure is not yet defined.
