# tools

Tools that run on your computer (Linux, Windows with WSL, or a Mac), plus the test suites. Every tool that writes to
the phone prints each command first, refuses anything but a single OnePlus 10T (fastboot product `taro`), and has a
dry run.

## Install and recovery

| Tool | What it does |
|---|---|
| `prepare-slots.sh` | [docs/INSTALL.md](../docs/INSTALL.md) section 7: `vbmeta_a/b` from your own backup with verification off, `dtbo_a/b` erased (or `--dtbo FILE`), slot B active (`--slot a\|none`). Dry run unless `--run`. Refuses unless exactly one device, Android model CPH2417 (`--accept-other-model` for a CPH2413 or CPH2415; `--model` when starting in fastboot), product `taro`, the same serial, unlocked, the bootloader's fastboot. Writes no other partition |
| `flash-all` | `--release DIR` flashes a downloaded release folder: checks its `SHA256SUMS`, joins and unpacks the root image, checks it, flashes it to `userdata` (wipes it) and the release's boot images to both slots, boots slot B (`--check`: no flash, no phone). `RELEASE=1 tools/flash-all` flashes a release image you built (`rootfs/out-release` and `vendor_boot-release.img`). Stops at the first failed fastboot step |
| `back-to-android` | [docs/INSTALL.md](../docs/INSTALL.md) section 13: slot A's four stock images (`--images DIR`), slot A active, `userdata` and `metadata` erased, reboot to recovery for Format data. Dry run unless `--run`. Never writes persist, modem, super or slot B |
| `wsl-attach` | Windows with WSL: hands the phone to WSL with usbipd-win in any mode (Android, fastboot, Weirdfish; never EDL). `--wait SECS` re-attaches it after each mode change; `--list` changes nothing. Checks that what it attached is a 10T and gives anything else back to Windows |
| `sync-slot-b.sh` | Runs on the phone under stock Android, as root: copies slot A's firmware partitions to slot B and checks each by hash ([docs/INSTALL.md](../docs/INSTALL.md) section 7) |
| `lib-phone-serial.sh` | Sourced by `flash-all`: the phone is `tmp/phone.serial` if you pinned one, else `$OVALTINE_SERIAL`, else the only 10T attached. With two 10Ts attached it refuses to guess |

## Firmware

`firmware/` reads the phone's own firmware and never ships it ([docs/FIRMWARE.md](../docs/FIRMWARE.md)):
`manifest.tsv` lists every file with its sha256 and where it comes from; `fetch-firmware` (`--adb`, `--from DIR`,
`--repo URL`, `--into-image`) and `extract-firmware.sh` read it from a running phone; `install-firmware` does the same
on the phone at first boot; `stage-firmware.sh` stages the redistributable files for a build.

## Build and release

| Tool | What it does |
|---|---|
| `mac-heavy` | The one-heavy-job-at-a-time lock that `build.sh` takes (`flock` on Linux) |
| `kernel-package` | Packs a built kernel for `phone-kernel-update` on the phone ([docs/KERNEL-UPDATE.md](../docs/KERNEL-UPDATE.md)) |
| `gpl-source` | Builds the GPL and LGPL source archive published with every image ([docs/SOURCE.md](../docs/SOURCE.md)) |
| `rootfs-drift` | Read-only on a running phone: writes `rootfs/manifest/` (package lists, enabled units) for `rootfs/release.sh` |
| `release/check-modules` | Checks that a root tree has one kernel's modules, `modules.dep` and `dm-mod`; `rootfs/release.sh --build` runs it |
| `release/emulate` | Boots a built root image in QEMU (Apple silicon or arm64 Linux) to try first-boot setup and the shell without a phone ([docs/INSTALL.md](../docs/INSTALL.md) section 8.5) |
| `release/image-scan`, `release/rename-user` | A read-only privacy audit of a built image, and the account rename the build does for `PHONE_USER` |
| `release/public-tree` | Lists, scans and stages the public copy of this repository (`public-allow.txt`, `public-scan-ok.txt`) |
| `sandbox/phone-gpu-preinit.c` | A small `LD_PRELOAD` library for Chromium's GPU process so its sandbox can start on freedreno; the image build compiles it |

## Developer helpers

`phone-ssh` and `phone-ser` reach a development image over USB (SSH with the development key, and the initramfs
serial console). They don't work with a release image as is; see [docs/INSTALL.md](../docs/INSTALL.md) section 10,
"Getting a shell".

## Tests

`test-all.sh` runs every suite (`bash tools/test-all.sh [filter]`; Linux or WSL with Node 20+, Python 3 with
GObject, D-Bus and rsync). The install tools are tested against fake `adb`, `fastboot` and `usbipd` programs
(`test-prepare-slots.sh`, `test-flash-all.sh`, `test-back-to-android.sh`, `test-wsl-attach.sh`), so no phone is
needed. CI runs the same on every pull request (`.github/workflows/ci.yml`).
