# Firmware

The OnePlus 10T needs proprietary firmware to use most of its hardware: the modem, the audio, sensor and compute
DSPs, the GPU's zap shader, the video engine, and the sensor and audio configuration files. These files belong to
Qualcomm and OnePlus. Their licences don't allow this project to redistribute them, so **neither this repository nor
a Weirdfish release image contains any of them**.

Every 10T already has its own copy in its stock partitions, and installing Weirdfish leaves those partitions alone.
So each phone supplies its own firmware. This page explains the three ways to do that.

The only firmware in the repository and the image is what may be redistributed: the ath11k Wi-Fi firmware from
linux-firmware, the wireless regulatory database, the GPU GMU firmware, and a few files built by this project. They
are the `redist` and `port` rows of [tools/firmware/manifest.tsv](../tools/firmware/manifest.tsv).

## What gets read, and what never does

All three routes read the same files from the same places: the 776 files listed as `oem` in the manifest, from the
phone's firmware partitions (`modem`, `dsp`, `bluetooth`, and `vendor` and `odm` inside `super`). Each file is
checked against the sha256 in the manifest before it is used.

Never opened: `persist`, `modemst1`, `modemst2`, `fsg`, EFS and every other per-phone partition. Those hold your
IMEI and calibration. Never done: writing to any partition. The tools only read, and only through read-only mounts.

The manifest was made from **OxygenOS 12 A.09 on the CPH2417**, the build [INSTALL.md](INSTALL.md) asks for. On any
other build some hashes differ and the tools stop. `--accept-other-build` keeps the files anyway and records every
difference; whether the port then works is not known. On a CPH2413 or CPH2415, expect differences (the table in
INSTALL.md section 1).

The fingerprint sensor's trusted apps (OnePlus's `uff_jv` and `uff_spi`, 20 files from `odm`'s `vendor/firmware`) are
oem rows too (since 8.2). Besides `/var/lib/phone-stock/odm/vendor/firmware`, the installer puts root-only copies in
`/usr/local/lib/fpjv/ta`, where the image's fingerprint backend (`/usr/local/libexec/fpjv-backend`, built into the
image) loads them. So the reader works after the first boot with nothing else to do; the image scan blocks any image
that would carry those files or enrolled prints. Checked on the development phone (8.1, slot a): 796 of 796 oem files
read and matched, the 20 TA files among them.

## Route A: the phone installs it on its first boot (default)

Nothing to do. A firmware-free image contains `ovaltine-firmware.service`. On the first boot it:

1. reads the files from the phone's own partitions, read-only, from the slot the phone booted from;
2. checks every file against the manifest;
3. installs them into the root filesystem and writes `/var/lib/ovaltine-firmware/installed`;
4. reboots once, so the DSPs, modem and GPU start with their firmware.

It runs before the sensor, modem and login services, and never again once the marker file exists.

UNTESTED on a phone. The installer has been run against an image on a Mac, not on a booting phone.

### When the first-boot install fails

Without the GPU's firmware the phone session can't start (Hyprland aborts without it). Images built after 8.2 check
for it first (`ovaltine-gpu-check`, run by greetd) and, when it is missing, don't start the session and show "The
screen can't start" with this section as the next step. 8.2 stays on the boot screen instead. The modem, sensors,
audio DSP and video decode are missing too. The USB serial console still offers a login (SSH too, if it was on). See
what happened:

```sh
journalctl -u ovaltine-firmware
sudo /usr/lib/ovaltine-firmware/install-firmware --partitions --check     # verify only, install nothing
```

Then, depending on the cause:

- **Hash differences** (another OxygenOS build or model, such as the CPH2413 or CPH2415): accept them knowingly and
  install, then reboot:

  ```sh
  sudo /usr/lib/ovaltine-firmware/install-firmware --partitions --accept-other-build
  sudo reboot
  ```

- **Partitions unreadable** (exit code 3): use route C with a copy from somewhere else, for example one you pulled
  before installing (route B).

`install-firmware` exit codes: 0 installed or verified, 1 files missing or different, 2 usage error, 3 source
unreadable.

## Route B: pull it to the Mac before you install

Use this to keep a spare copy, or to flash an image that already has your firmware inside so the first boot has
nothing to copy. The phone must be on stock OxygenOS 12 with root over adb from a Magisk boot image booted from RAM
([INSTALL.md](INSTALL.md) section 5; nothing gets flashed).

```sh
tools/firmware/fetch-firmware --adb
```

This writes the checked files to `firmware-owner/` (mode 700; `--out DIR` picks another folder) with a report in
`firmware-owner/EXTRACTED.txt`. It first prints the model and the bootloader's project number, and refuses a PGP110 or
an unknown project unless `--accept-other-build`. `--slot b` reads slot B instead of A.

To put the firmware into a downloaded or freshly built root image before flashing:

```sh
tools/firmware/fetch-firmware --adb --into-image rootfs/out-release/ovaltine-root.img
```

`--into-image` needs Docker and the `ovaltine-build` image ([INSTALL.md](INSTALL.md) section 8.1), and the image must
be inside the repository folder. You can also do it in two steps, `--adb` first and later
`--from firmware-owner --into-image ...`.

To build an image with your firmware in it from the start, pass the folder to the build:
`OWNER_FIRMWARE=firmware-owner rootfs/release.sh --build`.

UNTESTED: the `--adb` path has not run on any phone. It calls `su` by name, while the Magisk boot in INSTALL.md
section 5 provides `/debug_ramdisk/su`. Check `adb shell su -c id` before you start; if only
`adb shell /debug_ramdisk/su -c id` works, the script can't run as is.

## Route C: from a folder or a firmware repository

If you already have the files in the port's layout (`initramfs/firmware`, `rootfs/firmware`,
`rootfs/firmware-modem`, `rootfs/qcom-share`, `rootfs/phone-stock`), for example an earlier extraction:

```sh
tools/firmware/fetch-firmware --from DIR [--into-image IMG]
```

or from a git repository that holds that layout at its top:

```sh
tools/firmware/fetch-firmware --repo URL [--ref REF] [--into-image IMG]
```

The project doesn't host such a repository, because it can't redistribute the files. If a firmware repository is
linked from the release page later, it goes here. Files from any source are checked against the manifest exactly as
in the other routes, so a repository can't slip in something different without `--accept-other-build`.

### On a phone that already runs Weirdfish

Copy a firmware folder to the phone (with `scp`, or a USB stick), then install it from there and reboot:

```sh
sudo /usr/lib/ovaltine-firmware/install-firmware --from /path/to/firmware
sudo reboot
```

`fetch-firmware --to-phone` does the same from the Mac, and `fetch-firmware --ssh` reads a running phone's
partitions over SSH. Both go through `tools/phone-ssh`, the developer's helper, which uses the development key; they
won't reach a release image without changes to that script.

## Keep it private

A `firmware-owner/` folder, or an image you have put firmware into, holds Qualcomm's and OnePlus's files. Don't
publish it, commit it, upload it, or attach it to an issue. `firmware-owner/` is excluded from the public tree by
[tools/release/public-allow.txt](../tools/release/public-allow.txt).

## The tools

| Tool | Runs on | What it does |
|---|---|---|
| `tools/firmware/fetch-firmware` | Mac | Gets the files (`--adb`, `--ssh`, `--from`, `--repo`), checks them, optionally installs them (`--into-image`, `--to-phone`) |
| `tools/firmware/extract-firmware.sh` | Mac | The extraction behind `fetch-firmware --adb` and `--ssh` |
| `/usr/lib/ovaltine-firmware/install-firmware` | phone, as root | Installs from the phone's partitions (`--partitions`) or a folder (`--from`); `--check` verifies only |
| `ovaltine-firmware.service` | phone | Runs `install-firmware --partitions` on the first boot, then reboots once |
| `tools/firmware/stage-firmware.sh` | Mac | Lays out the firmware trees for an image build; `none` stages only the redistributable files |
| `tools/firmware/manifest.tsv` | | Every firmware file the port uses, with its sha256 and whether it is `oem`, `redist` or `port` |
