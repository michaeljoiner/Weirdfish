# Installing Weirdfish on a OnePlus 10T

This guide takes a stock OnePlus 10T to a working Weirdfish phone, step by step, and back again if you want.

Status, 2026-12-07: **nobody has installed Weirdfish on a second phone yet.** Every step below either ran on the one
development phone (a CPH2417) or is marked UNTESTED. The whole path in this guide, from OxygenOS 14 back to stock 12,
unlocking, backing up, preparing the slots and flashing release 8.2, ran on that phone from Windows with WSL on
2026-12-01, and the rebuilt 8.2 files were flashed and set up on it on 2026-12-05. This is a guide for someone
comfortable with a terminal, fastboot and the idea of losing the phone, not a one-click installer. Read the warning
at the top of the [README](../README.md) and [SECURITY.md](../SECURITY.md) before you start.

With an AI coding agent: [INSTALL-FOR-AGENTS.md](../INSTALL-FOR-AGENTS.md) is this guide turned into step-by-step
instructions for the agent, with the checks between steps and the points where it must stop and ask you.

## At a glance

| Step | What you do | Wipes the phone? | Rough time | Section |
|---|---|---|---|---|
| 0 | Check your model and OxygenOS build. On OxygenOS 15 build 1201 or later, stop here | no | 5 min | [1](#1-before-you-start), [3](#can-your-phone-go-back) |
| 1 | Copy off your photos, messages and authenticator apps | no | varies | [2](#2-back-up-what-is-yours) |
| 2 | Roll back to OxygenOS 12 (A.09) with OnePlus's own package | **yes** | 30 min | [3](#3-put-the-phone-on-oxygenos-12-a09) |
| 3 | Unlock the bootloader: `fastboot flashing unlock` | **yes** | 10 min | [4](#4-unlock-the-bootloader) |
| 4 | Back up every partition while OxygenOS 12 runs (root from RAM, nothing flashed) | no | 30 min | [5](#5-back-up-every-partition) |
| 5 | Prepare the slots: OxygenOS 12 firmware on both, `vbmeta` verification off, `dtbo` erased | no | 15 min | [7](#7-prepare-the-slots) |
| 6 | Download a release and check its sums | no | 20 min | [8](#8-get-an-image) |
| 7 | Flash it: `tools/flash-all --release <folder>` or the plain fastboot commands | **yes** | 30 min | [9](#9-flash) |
| 8 | First boot: the phone copies its own firmware, restarts once, then setup | no | 15 min | [10](#10-first-boot) |

The phone's proprietary firmware is never downloaded: it stays in the phone's own partitions, and Weirdfish copies
it from there on the first boot (section 6). Never flash `persist`, `modemst1`, `modemst2`, `fsg` or `oplusreserve*`
with anything but your own backup of the same phone, and never relock the bootloader.

Contents:

1. [Before you start](#1-before-you-start)
2. [Back up what is yours](#2-back-up-what-is-yours)
3. [Put the phone on OxygenOS 12 (A.09)](#3-put-the-phone-on-oxygenos-12-a09)
4. [Unlock the bootloader](#4-unlock-the-bootloader)
5. [Back up every partition](#5-back-up-every-partition)
6. [Your phone's firmware](#6-your-phones-firmware)
7. [Prepare the slots](#7-prepare-the-slots)
8. [Get an image](#8-get-an-image)
9. [Flash](#9-flash)
10. [First boot](#10-first-boot)
11. [Updates](#11-updates)
12. [When something breaks: rollback and recovery](#12-when-something-breaks-rollback-and-recovery)
13. [Going back to Android](#13-going-back-to-android)
14. [Data that belongs to your phone only](#14-data-that-belongs-to-your-phone-only)
15. [Troubleshooting the install](#15-troubleshooting-the-install)
16. [Known gaps](#16-known-gaps)

Paths in this guide are relative to the top of the repository (`tools/flash-all`, `rootfs/release.sh`).

## 1. Before you start

### What you lose

- **Android and everything in it.** Unlocking the bootloader wipes the phone, rolling back to OxygenOS 12 wipes it
  again, and the install turns `userdata` into the Linux root. After the install, Android does not boot.
- **Phone calls, emergency calls included.** Cellular calls and VoLTE don't work. Mobile data and SMS have never been
  tried with a SIM. Don't install this on a phone you need to call for help with. If you have a SIM to spare, the
  test in [SIM-TESTING.md](SIM-TESTING.md) is the most useful report you can send.
- **Verified boot.** The phone shows an "unlocked bootloader" warning at every power-on, and nothing checks that the
  software on it is what you installed ([SECURITY.md](../SECURITY.md)).
- **Banking and payment apps.** Android apps run in Waydroid, which doesn't pass Google's Play Integrity checks, so
  most banking, payment and some streaming apps won't run. Contactless payment is out of scope.
- **Possibly your warranty.** OnePlus's policy on unlocked phones differs by region and has changed over the years.
  Assume a repair centre can refuse a phone with an unlocked bootloader or damage caused by modified software.
- SuperVOOC fast charging, optical stabilisation and other hardware features listed in [HARDWARE.md](HARDWARE.md).

### Which 10T

| Model | Sold in | Status |
|---|---|---|
| CPH2417 | North America | The only model ever tested. 8 GB RAM, 128 GB storage. Runs single-SIM |
| CPH2415 | Europe and other global markets | Not tested. Same Qualcomm firmware release, built separately: firmware extraction reports 458 of 776 files as different (455 modem files, 3 re-signed GPU and video files) and needs `--accept-other-build` |
| CPH2413 | India | Not tested. Modem identical to the CPH2417's; 3 re-signed GPU and video files differ, so it needs `--accept-other-build` |
| PGP110 | China (sold as the OnePlus Ace Pro, ColorOS) | Not supported. A different hardware project (21841, the others are 21842), ColorOS firmware and Chinese unlock policies (section 4). Extraction refuses it unless `--accept-other-build` |

These numbers come from OnePlus's Android 12 rollback packages for each model (A.09 for the CPH2417, A.08 for the
other two), compared on the Mac; details in [MODEM.md](../phone-seed/docs/MODEM.md) "Other 10T models". The CPH2413 and
CPH2415 packages are `4190_sign_CPH2413_11_A_OTA_0080_all_e63867_00011011.zip` and
`4248_sign_CPH2415_11_A_OTA_0080_all_44864f_10100111.zip` on the same server as section 3's CPH2417 package; the server
still served both on 2026-11-18. Whether those packages install from OxygenOS 15 is untested.

SIM cards on other models: the CPH2413 and CPH2415 may report two SIM slots. Only one SIM works at a time; Weirdfish
uses whichever slot has a card. Bands are set by each phone's own radio hardware, so a CPH2413 keeps India's band
list (no US bands 12, 13, 17, 25, 66, 71). What to try with a SIM, per model and country: [SIM-TESTING.md](SIM-TESTING.md).

Find yours in Android under Settings > About device, or with `adb shell getprop ro.product.model`. The 16 GB RAM and
256 GB storage versions of the CPH2417 have not been tried either.

The kernel and device tree should be the same for every 10T (same SoC, SM8475, codename ovaltine), but the firmware
files, the partition contents and the calibration data come from each model's own stock system. A model other than
the CPH2417 is a fresh bring-up with real risk. If you try one, please report what happens.

### What you need

- A OnePlus 10T you can afford to lose. Several steps have run on only one phone, and there is no tested way to
  revive a phone whose bootloader partitions are damaged.
- A computer: a Mac, Linux, or Windows 11 with WSL (below). Installing a downloaded release needs only plain `adb`
  and `fastboot` commands and the scripts in `tools/` that run under `bash` (`prepare-slots.sh`,
  `firmware/extract-firmware.sh`). The full path, from going back to stock to flashing 8.2, ran from Windows with WSL
  on 2026-12-01. The flash alone ran from Linux once (release 8.1, 2026-11-25). The image build scripts use macOS
  tools (`networksetup`) and have run only on an Apple silicon Mac. `tools/flash-all` needs only `bash`, `fastboot`,
  `zstd` and `sha256sum` or `shasum`, so it runs on Linux, in WSL and on a Mac. This guide calls the computer "the
  Mac" where only the Mac route has been run.
- Checksums: on a Mac use `shasum -a 256`; on Linux and in WSL use `sha256sum`. The commands below show both where
  they differ. `shasum` exists only on the Mac.
- Android platform tools (`adb` and `fastboot`). Mac: `brew install --cask android-platform-tools`. Linux: your
  distribution's Android tools and udev rules (`android-tools` and `android-udev` on Arch,
  `android-sdk-platform-tools` and `android-sdk-platform-tools-common` on Debian and Ubuntu), so `fastboot` can reach
  the phone without root. Windows: see "Using Windows (WSL)".
- A USB-C data cable you trust, plugged straight into the computer (no hub).
- Docker with colima, for building the image: `brew install colima docker`. The build needs tens of GB of free disk
  (not measured on a clean machine) and a few hours the first time.
- Room for backups: about 3.3 GB for the partition backup, about 4 GB for the OxygenOS rollback package.
- The phone charged above 60 percent before any flash. A phone that dies in the middle of a flash may not boot.
- Room for the release: the 8.2 root image is 3.7 GB compressed and 17.2 GB unpacked.

### Using Windows (WSL)

The full path in this guide (sections 5 to 9.1 and 13) ran from a Windows 11 PC on 2026-12-01, with Ubuntu in WSL 2
and `usbipd-win`. What it took:

- **Hand the phone to WSL** for `fastboot` and the scripts. Once, in an administrator terminal:
  `usbipd list`, find the phone, then `usbipd bind --busid <BUSID>`. Then, in a normal terminal and again after
  every reboot or mode change of the phone (Android, fastboot and Weirdfish each show up as a new device):
  `usbipd attach --wsl --busid <BUSID>`. The BUSID depends on the USB port; check `usbipd list` each time.
  `tools/wsl-attach`, run in WSL, does that attach for you: it finds the phone in whichever mode it is in and says
  when a mode still needs its `usbipd bind`. `tools/wsl-attach --wait 600` keeps attaching it for ten minutes, across
  `fastboot reboot` and the first boot. The fastboot and Weirdfish ids are the same on other devices (every Pixel in
  fastboot is `18d1:d00d`), so it checks in WSL that what it attached is a 10T and hands anything else straight
  back to Windows; keep other phones unplugged anyway. To give the phone back to Windows: `usbipd detach --busid <BUSID>`.
  Old entries under "Persisted" in `usbipd list` are harmless; `usbipd unbind --guid <GUID>` removes one.
- **`fastboot` in WSL works**, including the 17 GB `userdata` write.
- **`adb` in WSL can read but not write.** Reading from the phone (the partition backup, the firmware extraction)
  worked, but any push to the phone above about 60 KB (an app, `boot.img` for Magisk, the rollback zip) stalled, and
  the USB link then stopped answering until the phone was detached and attached again, or replugged. For the Android
  steps that push files, use Windows' own `adb`: unzip Google's
  [platform-tools for Windows](https://developer.android.com/tools/releases/platform-tools), stop the WSL adb server,
  and leave the phone unattached so Windows keeps it.
- **If `adb devices` hangs in WSL** with no output, something on Windows may own adb's port 5037 (WSL's mirrored
  networking shares `localhost` with Windows). Use another port: `export ANDROID_ADB_SERVER_PORT=5038`.
- **Running the scripts from Git Bash with Windows `adb.exe`** needs `export MSYS2_ARG_CONV_EXCL="/data;/sys"`, or
  Git Bash rewrites phone paths such as `/data/local/tmp` into Windows paths.
- **`fastboot -w` from WSL** erased `userdata` but then failed with "make_f2fs failed with status 1". Section 13 now
  uses `fastboot erase` instead (`tools/back-to-android`), and recovery's Format data does the format.

### The order of work

1. Back up your personal data from Android (section 2).
2. Get the phone to OxygenOS 12 A.09 (section 3). Wipes the phone.
3. Unlock the bootloader (section 4). Wipes the phone.
4. Back up every partition (section 5) while OxygenOS 12 still runs. Optionally pull your firmware now too
   (section 6).
5. Prepare the slots (section 7), get an image (section 8), flash (section 9), first boot (section 10).

## 2. Back up what is yours

Copy off photos, messages, two-factor authenticator seeds, and anything else you care about. Move authenticator
apps and banking apps to another phone first: you can't get them back on this one.

## 3. Put the phone on OxygenOS 12 (A.09)

**You have to go back to an older OxygenOS before you can unlock the bootloader.** A 10T bought today runs OxygenOS
14 or 15, and on those the bootloader's fastboot mode is gone: `adb reboot bootloader` lands back in Android, and the
fastboot you can still reach (`fastbootd`) answers `flashing unlock` with "Unrecognized command". So the order is
always: roll back to OxygenOS 12 with OnePlus's own package, then unlock (section 4). Unlocking first and rolling
back later doesn't work.

### Can your phone go back?

Check before you do anything else, in Android under Settings > About device > Version. The build looks like
`CPH2417_15.0.0.1002(EX01)` or `CPH2417_11_A.09`.

| Your build | What to do |
|---|---|
| OxygenOS 12 (`..._11_A.xx`) | Nothing to roll back. A.09 on a CPH2417 is what the port was made on; on another A build, go to A.09 below so the firmware check in section 6 matches |
| OxygenOS 13 or 14 | Roll back with the package below. The development phone went from 14 (F.69) to 12 A.09 this way |
| OxygenOS 15, build 1002 or earlier (`15.0.0.1002` and below) | Owners on XDA report the rollback still works. Not tried here |
| OxygenOS 15, build 1201 or later | **Stop.** Owners on XDA report that OnePlus blocked rollback from these builds: the local update app fails with "fail to install", and with no way back to 12 or 13 the bootloader can't be unlocked. No workaround was known in late 2026. Don't try other tools that claim to force it |

The last two rows come from forum reports by 10T owners (2025 and 2026), not from a test here or from OnePlus. If you
are unsure, ask in an [install report](https://github.com/michaeljoiner/Weirdfish/issues/new?template=install-report.yml) before you start, and say your
exact build.

**Don't update** a 10T you plan to use for this. Turn off automatic system updates in Android first (Settings >
About device > Version > the gear or menu > Auto download off), because one OTA can move the phone into the blocked
range.

### Why this build

The firmware level matters for three separate reasons:

- **Fastboot mode.** On OxygenOS 14 and later, the 10T's bootloader skips its own fastboot mode: `adb reboot
  bootloader` and the key combination both boot straight back to Android, and the userspace fastboot (`fastbootd`)
  refuses `flashing unlock`. OxygenOS 12 doesn't have this problem. OxygenOS 13 was not tried.
- **Firmware hashes.** The firmware list the port checks against (`tools/firmware/manifest.tsv`) was made from
  OxygenOS 12 A.09 on the CPH2417. On another build the extraction reports differences (section 6).
- **Both slots.** The phone has two copies of its bootloader and firmware (slots A and B). Both must hold the
  OxygenOS 12 versions, or the slot with the newer bootloader can't reach fastboot (section 7).

### How the development phone got there

The development phone went from OxygenOS 14 (F.69) to OxygenOS 12 A.09 on 2026-10-14 with OnePlus's official North
American rollback package. **This wipes the phone.**

1. Get the rollback package for your model and the OnePlus local update app. The ones used were
   `4188_sign_CPH2417_11_A_OTA_0090_all_5f7153_10100001.zip` (md5 `4fed15f0c4811d06246b4e643517c08c`) and
   `OTA-localUpdate-Oplus_key0522.apk` (md5 `9cb77dbd44a7983cbde8d465f89dc919`). Both are OnePlus's files and are not
   part of this project. They came from `oxygenos.oneplus.net`, which had no public DNS record at the time; it was
   reached with `curl --resolve oxygenos.oneplus.net:443:23.48.224.239 ...` (an Akamai edge address that may have
   changed). Check the md5 of whatever you download.
2. Install the app (`adb install OTA-localUpdate-Oplus_key0522.apk`). It shows in the app drawer as "Software update".
   The Settings entry with the same name is Google's updater and can't install a local zip.
3. Copy the zip to the phone (`adb push <zip> /sdcard/`) and install it from that app. The phone wipes and comes up on
   OxygenOS 12.
4. Don't accept the OxygenOS update the phone offers afterwards.

What is not known:

- Whether this rollback still works from OxygenOS 15, which the 10T received in 2025. UNTESTED.
- Whether rollback packages for the CPH2413, CPH2415 or PGP110 exist or still download.
- Anti-rollback. In January 2026 OnePlus started blowing hardware anti-rollback fuses on some newer models (the
  OnePlus 13, 13T and 15 were named in news reports), so that installing older software bricks them, and it pulled
  rollback packages for some of those models. The 10T was not named in any report we found, and the development
  phone's rollback worked in October 2026. We don't know whether a later 10T update added anti-rollback. If your 10T
  has an update from 2026 installed, search for reports from 10T owners before you roll back, and stop if you find
  any doubt.

If your phone is already on OxygenOS 12 A.09, skip this section. Check under Settings > About device > Version; the
build is shown as something like `CPH2417_11_A.09`.

## 4. Unlock the bootloader

This is the only path that has been tested, on the CPH2417 on OxygenOS 12.

1. In Android: Settings > About device, tap the build number seven times. Then in Developer options turn on
   **OEM unlocking** and **USB debugging**, and allow the computer when the phone asks.
2. On the computer: `adb reboot bootloader`. The phone shows the fastboot screen. `fastboot devices` should list it.
3. `fastboot flashing unlock`, then confirm on the phone with the volume keys and the power key. **This wipes the
   phone.**
4. The phone restarts into Android setup. Set it up with no account (you are about to wipe it again), turn USB
   debugging back on, and go on to section 5 while OxygenOS 12 still runs.

Getting to fastboot by hand: hold Power and Volume Up until the screen goes black, then let go and hold only Volume
Down.

What we know about unlocking other variants, from public reports only (none of it tested here):

- Global OxygenOS 10T models (CPH2413, CPH2415, CPH2417) unlock with the plain `fastboot flashing unlock`: no
  unlock code or token from OnePlus was needed on the development phone.
- If **OEM unlocking** is greyed out, the phone may be carrier-locked or not yet online long enough. We have not seen
  this on a 10T and don't know a workaround.
- Chinese ColorOS phones (PGP110): OnePlus runs a "Deep Testing" application program for Chinese-market phones, and
  in 2026 tightened it for ColorOS 16 devices (quotas, a review of several working days, an unlock window that
  expires). Whether the 10T's Chinese twin falls under it is not known. We can't help with that model.

## 5. Back up every partition

Some partitions are unique to each phone: they hold the IMEI, the radio calibration (Wi-Fi, cellular) and the sensor
calibration. If they are lost, nothing in the world can restore them.

| Partition | Holds |
|---|---|
| `persist` | sensor calibration, Wi-Fi and Bluetooth data, DRM keys |
| `modemst1`, `modemst2`, `fsg` | modem data: IMEI, RF calibration |
| `oplusreserve1` to `oplusreserve5` | OnePlus calibration and device data |

Rules:

- **Never share these images**, never upload or commit them, and never write them to a different phone. Restore one
  only to repair the same phone (for example `fastboot flash persist persist.img`).
- Back up **all** partitions, not only these. The development phone's backup has raw images of all 121 partitions
  except `userdata`, `super`, `rawdump` and `logdump`, about 3.3 GB, checked against its `SHA256SUMS`.

Reading partitions needs root for one boot. The development phone got it from a Magisk-patched boot image booted from
RAM, which flashes nothing:

1. Get the stock `boot.img` of your exact build. It is inside the rollback zip's `payload.bin`; a payload dumper tool
   (for example `payload-dumper-go`) extracts it. Patching that A.09 `boot.img` in Magisk 30.7 and booting the result
   from RAM was tested on 2026-12-01; the `boot.img` used had been taken out of this zip earlier, so the payload
   dumper step itself was not rerun.
2. Install the Magisk app on the phone (the APK from Magisk's GitHub releases,
   [github.com/topjohnwu/Magisk/releases](https://github.com/topjohnwu/Magisk/releases); 30.7 was used), copy `boot.img` over, patch it in the app ("Install", "Select and patch a
   file") and copy the patched image back to the computer (`adb pull /sdcard/Download/magisk_patched-<...>.img`).
3. Boot it from RAM and allow root:

   ```sh
   adb reboot bootloader
   fastboot boot magisk_patched-<...>.img     # boots from RAM, flashes nothing
   adb shell /debug_ramdisk/su -c id           # allow "Shell" in Magisk's Superuser tab, then run it again
   ```

   It should print `uid=0(root)`. On the development phone Magisk allowed the shell without asking, and plain
   `adb shell su -c id` worked as well.

4. Read every partition. It streams over USB, so nothing is written to the phone. Tested on 2026-12-01:
   121 images, 3.3 GB, about 10 minutes.

   ```sh
   mkdir -p backup/mine && cd backup/mine
   for p in $(adb shell /debug_ramdisk/su -c 'ls /dev/block/by-name' | tr -d '\r'); do
     case $p in userdata|super|rawdump|logdump|sd[a-z]) continue;; esac
     adb exec-out /debug_ramdisk/su -c "dd if=/dev/block/by-name/$p bs=1m 2>/dev/null" > "$p.img"
   done
   shasum -a 256 *.img > SHA256SUMS      # Mac; on Linux or WSL: sha256sum *.img > SHA256SUMS
   ```

   Keep the `sd[a-z]` skip. `/dev/block/by-name` on the 10T also lists the whole disks `sda` to `sdf`, and `sda`
   alone holds `userdata` (over 200 GB), so without it the loop tries to copy the entire phone.

   Check that no image is empty (`ls -lS`), and check that the copy reads back: `shasum -a 256 -c SHA256SUMS` on a
   Mac, `sha256sum -c SHA256SUMS` on Linux or WSL. Then
   compare a few against the phone, for example
   `adb shell /debug_ramdisk/su -c 'sha256sum /dev/block/by-name/persist'` against the `persist.img` line. Keep at
   least two copies, one of them off this computer.

If you want to pull your firmware to the computer now (section 6, option B), stay in this rooted session.

## 6. Your phone's firmware

Weirdfish doesn't ship the phone's proprietary firmware (DSPs, modem, GPU zap shader, video, sensor and audio
configuration). Those files belong to Qualcomm and OnePlus and may not be redistributed, so neither this repository
nor a release image contains them. Your phone already has them in its stock partitions, and the install leaves those
partitions alone. There are three ways to get them onto Weirdfish; [FIRMWARE.md](FIRMWARE.md) has the details.

- **A. Let the phone do it (the default).** Do nothing now. On the first boot, `ovaltine-firmware.service` reads the
  files from the phone's own partitions, checks each one, installs them and reboots once (section 10).
- **B. Pull them to the computer now**, while the phone runs OxygenOS 12 rooted from RAM (section 5):

  ```sh
  tools/firmware/fetch-firmware --adb      # writes firmware-owner/ and checks every file
  ```

  Then either put them into the image before flashing (`--into-image`, section 8) or keep the folder as a spare copy.
- **C. From a folder or repository you already have**: `tools/firmware/fetch-firmware --from DIR` or
  `--repo URL`.

Whatever the route, every file is checked against the sha256 list in `tools/firmware/manifest.tsv`, made from
OxygenOS 12 A.09 on the CPH2417. On another build the hashes differ and the tools stop; `--accept-other-build` keeps
the files and records each difference. Whether the port works with another build's firmware is not known. Only the
firmware partitions are read (modem, dsp, bluetooth, vendor, odm). `persist`, `modemst1`, `modemst2`, `fsg` and the
other per-phone partitions are never opened, and nothing is written to any partition.

The `--adb` path (B) was tested on 2026-12-01 on the development phone (CPH2417, A.09, Magisk boot from RAM): it
reported `placed 796, missing 0, differing 0` and `EXTRACT_FIRMWARE_OK` in about a minute. That run first needed a
fix in `extract-firmware.sh` (files from `vendor` and `odm` were copied onto themselves and the script stopped with
"are the same file"); use a checkout that has it. The extraction calls `su` by name, which worked under Magisk; check
`adb shell su -c id` first.

The first-boot install (A) ran on a phone for the first time on 2026-12-01, with the corrected 8.2 image. About 12
minutes after the flash the phone copied its firmware, rebooted once by itself and came up with a working GPU and
the setup screen. The first 8.2 upload could not do this (section 10).

A folder of firmware, or an image you put it into, holds Qualcomm's and OnePlus's files. Keep it to yourself: don't
publish it, commit it or attach it to an issue.

## 7. Prepare the slots

The phone has two slots, A and B, each with its own bootloader, firmware and boot images. Weirdfish uses them like
this:

| | Slot A | Slot B |
|---|---|---|
| Bootloader and firmware partitions | OxygenOS 12 | OxygenOS 12 (copied from A in this step) |
| `boot`, `vendor_boot` | Weirdfish kernel from the last full install, kept as a fallback | Weirdfish kernel, updated by kernel updates; the active slot |
| `dtbo` | erased | erased |
| `vbmeta` | verification off | verification off |

Both slots boot the same Linux root on `userdata`. **Android does not stay on slot A**: `tools/flash-all` writes the
Weirdfish kernel to both slots and replaces `userdata`. Android's system partitions (`super`) are left alone, which is
what makes going back possible (section 13).

The bootloader needs three things before it boots a mainline kernel. On the development phone all three were done by
hand. Part 1 runs on the phone; parts 2 and 3 are one script, `tools/prepare-slots.sh`.

1. **Both slots carry the OxygenOS 12 firmware.** `tools/sync-slot-b.sh` copies slot A's firmware partitions (abl,
   aop, xbl, tz, modem, dsp and the others; not boot, vendor_boot, dtbo, vbmeta or the dynamic partitions) to slot B
   and checks each by hash. It runs on the phone, as root, on stock Android booted from slot A, and refuses to run
   from slot B. After the rollback, check which slot is active first (`adb shell getprop ro.boot.slot_suffix`). Then
   (tested 2026-12-01: every partition was already the same, so it wrote nothing and printed `SYNC_ALL_OK`):

   ```sh
   adb push tools/sync-slot-b.sh /data/local/tmp/
   adb shell /debug_ramdisk/su -c 'sh /data/local/tmp/sync-slot-b.sh'
   ```

2. **`vbmeta` with verification off** on both slots, using the stock `vbmeta` image from your own backup, and
3. **`dtbo` erased** on both slots, then slot B made the active slot.

   `tools/prepare-slots.sh` does 2 and 3 from Linux, or from Windows in WSL with the phone attached by usbipd
   (section 1, "Using Windows (WSL)"). Start with the phone booted into Android with USB debugging on, so the script can read the model: it
   refuses anything but a CPH2417 (`--accept-other-model` lets a CPH2413 or CPH2415 through, section 1), and it also
   refuses unless exactly one device is connected, the bootloader's fastboot answers product `taro` with the same
   serial, the bootloader is unlocked, and it is the bootloader's fastboot rather than fastbootd. It writes only
   `vbmeta_a`, `vbmeta_b`, `dtbo_a` and `dtbo_b`, and switches the active slot.

   It is a dry run unless you add `--run`: first look at what it would do, then run it.

   ```sh
   tools/prepare-slots.sh --vbmeta backup/mine/vbmeta_a.img          # dry run: checks the phone, prints the plan
   tools/prepare-slots.sh --vbmeta backup/mine/vbmeta_a.img --run    # reboots to the bootloader and does it
   ```

   Every adb and fastboot command is printed before it runs. The script, dry run and `--run`, was tested on
   2026-12-01 from WSL with the `vbmeta_a.img` from the section 5 backup. Underneath, it is these commands:

   ```sh
   adb reboot bootloader
   fastboot --disable-verification flash vbmeta_a backup/mine/vbmeta_a.img
   fastboot --disable-verification flash vbmeta_b backup/mine/vbmeta_a.img
   fastboot erase dtbo_a
   fastboot erase dtbo_b
   fastboot --set-active=b
   ```

   The phone stays in fastboot for section 9. Options: `--slot a|none` (the active slot, or leave it), `--dtbo FILE`
   (flash a dtbo image instead of erasing), `--serial SERIAL`. If the phone is already in fastboot, pass the model
   from Settings > About device with `--model CPH2417`; fastboot cannot report it. A step that fails stops the
   script; nothing after it runs. With WSL, attach the phone again with usbipd after the reboot to the bootloader if it
   does not show up (the script waits 3 minutes).

## 8. Get an image

A release image carries no firmware (section 6), so it can be published. Two ways to get one:

- **Download** the release files from the project's GitHub Releases page, once a release is published: the
  compressed root image, the two boot images and `SHA256SUMS` ([RELEASES.md](RELEASES.md) lists the names). Check the
  sums first, then flash them with `tools/flash-all --release <folder>` (section 9) or the plain commands of section
  9.1, on Linux, in WSL or on a Mac. 8.2 is the first published release.
- **Build** it yourself from this repository, as below. A build from the public tree alone ran to the end on
  2026-11-21 with no firmware, once the prebuilt packages were in place (section 8.4).

Optional, either way: put your own firmware into the root image before you flash, so the first boot doesn't have to
copy it:

```sh
tools/firmware/fetch-firmware --adb --into-image rootfs/out-release/ovaltine-root.img
```

`--into-image` needs Docker and the `ovaltine-build` image (section 8.1), and the image must sit inside the
repository folder. That image now holds your firmware: keep it to yourself.

### 8.1 Build environment

On macOS (Apple Silicon) with Colima, or natively on arm64 Linux with Docker:

```sh
colima start --arch aarch64 --cpu 6 --memory 12 --disk 120     # macOS only; skip on arm64 Linux
docker build --no-cache -t ovaltine-build docker/
docker volume create ovaltine-kbuild
```

The kernel tree lives in that volume at `/build/linux`. The image is built on `japq7s/linux-sm8450-mainline`
branch `senna-7.3` (Linux 7.3-rc7 plus SM8450/SM8475 base support, commit `568f67832bd412ad47d8da3e77be9a835aff9986`)
plus every patch in `kernel/patches/` and built-in driver in `kernel/src/`. Clone that branch shallowly into the volume
(verified on a clean volume from the public tree on 2026-11-21):

```sh
docker run --rm -v ovaltine-kbuild:/build ovaltine-build sh -c '
  git clone --depth 1 --branch senna-7.3 https://github.com/japq7s/linux-sm8450-mainline.git /build/linux &&
  test "$(git -C /build/linux rev-parse HEAD)" = "568f67832bd412ad47d8da3e77be9a835aff9986"'
```

Also download the Arch Linux ARM root tarball and its checksum into `rootfs/` (needed for section 8.4):
`ArchLinuxARM-aarch64-latest.tar.gz` and `ArchLinuxARM-aarch64-latest.tar.gz.md5` from `os.archlinuxarm.org/os/`.

### 8.2 Stage the redistributable firmware

```sh
tools/firmware/stage-firmware.sh none tmp/fw-stage
```

With `none` it stages only the files the port may redistribute (ath11k Wi-Fi from linux-firmware, wireless-regdb,
the GPU GMU firmware) and the files built here, which is what a release image carries. If you build an image for
yourself with your own firmware inside, pass your `firmware-owner` folder instead of `none`. Either way it takes
only files listed in the manifest and refuses a missing or changed one.

### 8.3 Kernel and boot images

The boot image takes the staged firmware into its initramfs (`INITRAMFS_FIRMWARE`). Either run `build.sh` (which
accepts `INITRAMFS_FIRMWARE`, `KBUILD_VOL`, and `DOCKER_IMAGE`) or invoke the container directly (verified on
2026-11-21 from a clean staged public tree, no config or module difference against the development kernel):

```sh
INITRAMFS_FIRMWARE="$PWD/tmp/fw-stage/initramfs/firmware" ./build.sh
```

Or directly with Docker:

```sh
docker run --rm -e INITRAMFS_FIRMWARE=/port/tmp/fw-stage/initramfs/firmware \
  -v ovaltine-kbuild:/build -v "$PWD":/port ovaltine-build bash /port/kernel/build-in-container.sh
```

It resets the kernel tree to the base commit, applies `kernel/patches/*.patch` in order, copies `kernel/src/*.c` and
`kernel/dts/*.dts*`, and writes `out/boot.img`, `out/vendor_boot.img`, `out/vendor_boot-release.img` (the same with
`ovaltine.release=1`: no root shells over USB), the kernel modules (`out/modules.tar.gz`), and checksums
(`out/SHA256SUMS`, `out/SHA256SUMS.release`).

### 8.4 Root filesystem

The root image build installs packages built for this phone (Hyprland, libcamera, the sensor and modem stack, the
camera apps, the Steam launcher) from `rootfs/pkgs/`. Those binary packages are not in the repository. Build them
from the recipes in `packages/` and the `camera-*` folders with `makepkg` on aarch64 Arch Linux
(`packages/libcamera/build-in-arch-container.sh` shows how in a container), or unpack a packages archive from a
release if one is published. `release.sh --build` refuses to start without them.

Make an SSH key for the phone if you want SSH (you can add one later instead):

```sh
ssh-keygen -t ed25519 -f ~/.ssh/weirdfish -C weirdfish
```

Then:

```sh
rootfs/release.sh --dry-run                                         # checks only; must report 0 blocking
PHONE_USER=user OWNER_FIRMWARE=none OWNER_SSH_PUBKEY=keys/mine.pub rootfs/release.sh --build
```

- `PHONE_USER` is the name of the Unix account on the phone. Pick any; it appears on no screen.
- `OWNER_FIRMWARE=none` builds a firmware-free image (the phone installs its own on first boot). To build a private
  image with your firmware inside, give your `firmware-owner` folder instead.
- `OWNER_SSH_PUBKEY` is optional. Leave it out and the image has no SSH key and SSH stays off.

Paths must be inside the repository folder (the build container sees only that folder), so copy the `.pub` file in
first, for example to `keys/mine.pub`. The build refuses the project's development key. It writes
`rootfs/out-release/ovaltine-root.img` (btrfs, sparse, about 6 GB used) and its `SHA256SUMS`, then mounts the image
read-only and fails if it lacks its kernel modules: one kernel release, the same as `out/modules.release`, with
`modules.dep` and `dm-mod`, which the first boot's firmware copy needs (`tools/release/check-modules`). An image that
fails there must not be published: 8.2's first upload had no modules and never left the splash. The image file is
sparse: move or copy it with `mv` or `cp -c`, not a plain copy, or it grows to its full 18 GB.

### 8.5 Try it first, without a phone

`tools/release/emulate` boots the root image in QEMU on an Apple Silicon Mac (HVF) or an arm64 Linux machine (KVM),
so you can walk through the first-boot setup, Settings and the apps before you wipe anything. The phone's own kernel
can't run in a virtual machine, so it uses Arch Linux ARM's generic kernel from the tarball the build already
downloaded; the userspace is the image as built.

```sh
brew install qemu                       # or your distribution's qemu-system-aarch64
tools/release/emulate                   # a window; click to tap, drag to swipe
tools/release/emulate --headless &      # or no window, driven from a terminal:
tools/release/emulate shot s.png        #   screenshot
tools/release/emulate tap 540 1800      #   tap at a pixel of the screenshot
tools/release/emulate type 'some text'  #   type (US layout)
tools/release/emulate stop
```

It never writes the image: it boots a copy-on-write clone in `tmp/emulate/` that keeps its state between runs
(`--fresh` starts over). It needs Docker with the build image (8.1), about 6 GB free and 4 GB of RAM for the virtual
machine. Everything that needs the phone's hardware (modem, cameras, sensors, fingerprint, Wi-Fi, battery, the power
key) is missing in the emulator; those parts should say so, not break. Skip the Wi-Fi page there: the emulator has
a wired connection instead.

## 9. Flash

**A downloaded release**: put every release file in one folder, put the phone in fastboot mode (section 4, "Getting
to fastboot by hand") with exactly one phone connected, then:

```sh
tools/flash-all --release ~/Downloads/weirdfish-8.2 --check   # checks, joins and unpacks; flashes nothing
tools/flash-all --release ~/Downloads/weirdfish-8.2           # the same checks, then the flash below
```

It checks every downloaded file against the release's `SHA256SUMS`, joins the `.zst.partNN` files, unpacks the root
image with `zstd` (about 17 GB unpacked, sparse) and checks the result, then writes the release's own `boot` and
`vendor_boot` images. It stops before writing anything if a sum doesn't match, and stops at the first fastboot step
that fails, before the slot switch and the reboot. `tools/flash-all --release` was tested with a fake `fastboot` only (`tools/test-flash-all.sh`), not yet on a phone: section 9.1 has the same steps written out, and
that path flashed 8.1 and 8.2. `RELEASE=1 tools/flash-all` without `--release` stops with "boot images hash
mismatch" on a downloaded release, because it reads the build's `out/` folder.

For an image you built: put the phone in fastboot mode (section 4, "Getting to fastboot by hand"), connect it, and
check `fastboot devices` shows exactly one phone. Then:

```sh
echo <your serial from fastboot devices> > tmp/phone.serial    # optional: refuse any other phone
RELEASE=1 tools/flash-all
```

What it does, from the script:

1. Finds the phone: the only 10T attached (fastboot product `taro`), or the serial in `OVALTINE_SERIAL` or
   `tmp/phone.serial`. It refuses a phone that doesn't answer product `taro` with that serial.
2. Checks the root image against `rootfs/out-release/SHA256SUMS` and the boot images against `out/SHA256SUMS` and
   `out/SHA256SUMS.release`.
3. Flashes `ovaltine-root.img` to `userdata` (**wipes it**).
4. Flashes `boot.img` and `vendor_boot-release.img` to both slots.
5. Sets slot B active and reboots. It prints `FLASH_ALL_DONE`.

It doesn't touch `dtbo`, `vbmeta`, `super` or any firmware partition.

Always use `RELEASE=1`. Without it, `flash-all` takes the development root image from `rootfs/out` and the
development `vendor_boot.img`, which opens root shells over USB. Setting `ROOTFS=` alone has the same problem.

UNTESTED with `RELEASE=1`: release 8.1 was flashed with the plain commands in section 9.1, not with `flash-all`.

### 9.1 Flashing from a Linux computer

These are the commands `tools/flash-all` runs, written out by hand. Tested once: the 8.1 release image was flashed
this way from Linux (Ubuntu in WSL, the phone handed over with `usbipd`) to the development phone on 2026-11-25; all
writes said OKAY, and writing `boot_a` right after the large `userdata` write took about 12 minutes. They write
exactly three things: the root image to `userdata`, and `boot` and `vendor_boot` on both slots. Never add
other partitions to them, and never flash `persist`, `modemst1`, `modemst2`, `fsg` or `oplusreserve*` with anything
but your own backup of the same phone.

Put the phone in fastboot mode with exactly one phone connected, then from the folder holding the release files:

```sh
sha256sum -c --ignore-missing SHA256SUMS      # every file must say OK; stop if one doesn't
cat weirdfish-<version>-root.img.zst.part* > weirdfish-<version>-root.img.zst   # if the image comes in parts (8.2 does)
zstd -d weirdfish-<version>-root.img.zst -o ovaltine-root.img
sha256sum -c --ignore-missing SHA256SUMS      # now also the joined .zst and ovaltine-root.img: OK

fastboot devices                              # exactly one line
fastboot getvar product                       # must say taro; if not, stop: this is not a 10T

fastboot flash userdata ovaltine-root.img     # wipes userdata
for slot in a b; do
  fastboot flash boot_$slot        weirdfish-<version>-boot.img
  fastboot flash vendor_boot_$slot weirdfish-<version>-vendor_boot.img
done
fastboot --set-active=b
fastboot reboot
```

The release file names are described in [RELEASES.md](RELEASES.md). Use the `vendor_boot` image from the release,
which is the release one; a `vendor_boot.img` from a development build opens root shells over USB.

## 10. First boot

What you see, from [phone-seed/docs/BOOT.md](../phone-seed/docs/BOOT.md):

1. The OnePlus logo with the unlocked-bootloader warning. It comes from the bootloader and can't be removed.
2. About a second of black while the display driver takes over.
3. The Weirdfish boot screen at about 3 seconds: the Weirdfish fish, the name, a thin progress bar, and the Arch
   Linux ARM logo at the bottom.
4. On a firmware-free image, the first boot copies the phone's own firmware from its stock partitions
   (`ovaltine-firmware.service`, up to five minutes) and then **reboots once** by itself. That is expected. Images
   built after 8.2 say so on the boot screen ("Setting up this phone ... then restarts once"); on 8.2 the screen
   shows only the moving bar during the copy, which with the flash before it took about 12 minutes on the
   development phone.
5. The next boot does the rest of the one-time work (SSH host keys, copying your sensor calibration, sensor
   services), so it is slower than later boots. Sensors can take up to a minute to appear.

If the firmware copy fails, the GPU has no firmware and the phone session can't start. Images built after 8.2 then
stop on a screen that says "The screen can't start" and names the next step; 8.2 itself stays on the boot screen
with the bar stopped and nothing more happening. Either way the USB serial console (section 10, "Getting a shell")
still offers a login.
[FIRMWARE.md](FIRMWARE.md), "When the first-boot install fails", has the fix.

**Known problem with the first 8.2 upload (2026-11-30 assets, root image sha256 `2280caa0...`):** that root image
has no kernel modules. On the development phone the first boot never left the Weirdfish splash: the firmware copy
could not read `vendor` and `odm` (no device-mapper) and refused to install, and the session (Hyprland) crashed.
The serial console still answers with a login prompt. Corrected 8.2 files replaced it on 2026-12-01, and 8.2 was
rebuilt with later fixes on 2026-12-04: the current unpacked `ovaltine-root.img` is sha256
`5862e165bb752011bb4e1cb1cf27858784ac9ac52c33e9b572efed29b3dd9c7f` and the source tar is
`ovaltine-source-20261204.tar`. Run the checks in [RELEASES.md](RELEASES.md) and compare that line before you flash. If you flashed the old image, nothing on the phone's own partitions was touched: flash the corrected
root image to `userdata` with section 9.1 (the boot and vendor_boot images did not change). Tested 2026-12-01: after
that reflash the phone copied its firmware, rebooted once by itself (about 12 minutes after flashing) and opened the
setup flow below.

### The setup flow, page by page

On a release image the phone starts into its session and covers the home screen with one setup flow (from
`phone-seed/shell/ui/welcome.js`; the pages are described in
[phone-seed/docs/ONBOARDING.md](../phone-seed/docs/ONBOARDING.md)). Every page but the password has **Not now** or
**Skip**, and Settings has all of it later. The pictures are the 8.2 setup pages, rendered from the shell's code
with made-up data ("Home" and "Cafe" are example Wi-Fi networks).

| | | |
|---|---|---|
| <img src="media/setup/password.jpg" alt="Welcome to Weirdfish: choose a password for this phone, typed twice" width="200"> | <img src="media/setup/pin.jpg" alt="Set a passcode: 6 digits (recommended), 4 digits, or letters and numbers" width="200"> | <img src="media/setup/pin-pad.jpg" alt="Choose a passcode: a number pad with six empty dots" width="200"> |
| **1. Password.** At least 8 characters, twice. There is no default password. It is the password for `sudo` and for anything that asks who you are; root stays locked | **2. Passcode** for the lock screen: 6 digits by default, or 4 digits, or letters and numbers | Forget the passcode and there is no way past it on a release image: you reinstall, which erases the phone |
| <img src="media/setup/finger-ask.jpg" alt="Which finger? A fingerprint icon and buttons for each finger" width="200"> | <img src="media/setup/finger-saved.jpg" alt="Fingerprint saved: Right thumb, with Continue and Add another finger" width="200"> | <img src="media/setup/wifi.jpg" alt="Connect to Wi-Fi: connected to an example network, another secured network, and Other network" width="200"> |
| **3. Fingerprint** (when a passcode is set): pick a finger, touch the reader until it is saved | Add up to five fingers, here or later in Settings > Security | **4. Wi-Fi.** Tap a network and type its password |
| <img src="media/setup/location.jpg" alt="Location: switches for precise location and Wi-Fi positioning" width="200"> | <img src="media/setup/timezone.jpg" alt="Time zone: a search field and a list of cities with their UTC offsets" width="200"> | <img src="media/setup/name.jpg" alt="Name your agent: Agent, Computer, or type your own; it is also the wake word" width="200"> |
| **5. Location**, for the time zone, the weather and photo places | **6. Time zone**: search for a city | **7. Your agent's name.** It is also the wake word: "Hey Agent" |
| <img src="media/setup/appearance.jpg" alt="Appearance: dark, light or all, eight themes and an accent colour" width="200"> | <img src="media/setup/wallpaper.jpg" alt="Wallpaper: a lock screen preview, still wallpapers and four live wallpapers" width="200"> | <img src="media/setup/sites.jpg" alt="Popular sites: Gmail, YouTube, Google Maps and Netflix as web apps" width="200"> |
| **9. Look**: theme, accent colour, text size and display size | Still and live wallpapers | **10. Apps**: which apps stay on Home, and popular sites as web apps signed in through the Browser |
| <img src="media/setup/getapps.jpg" alt="Get apps: four Linux apps from Flathub with switches" width="200"> | <img src="media/setup/gestures.jpg" alt="Getting around: swipe gestures for home, switching apps, search, notifications, back and the agent" width="200"> | <img src="media/setup/done.jpg" alt="You're all set: a summary of Wi-Fi, passcode, agent and look, and Start using Weirdfish" width="200"> |
| A few Linux apps from Flathub, installed in the background | **11. Getting around**: every gesture is a swipe | **Done.** Tap **Start using Weirdfish** |

Page 8, **Sign in to an AI**, lists the agents with Sign in buttons and offers the switch that lets agents work on
the phone. It is optional: skip it if you don't want agents. [AGENTS.md](AGENTS.md) explains each provider, the
switch, and what agents can and can't do; read the agent section of [SECURITY.md](../SECURITY.md) before you turn
it on.

After setup:

- **SIM card**: untested on Weirdfish. Calls have no sound and emergency calls don't work. To test one and report
  back: [SIM-TESTING.md](SIM-TESTING.md).
- **Agents**: Settings > Agents, if you want them ([AGENTS.md](AGENTS.md)).

### Getting a shell

- **SSH** is on only if you built the image with `OWNER_SSH_PUBKEY`. Over the USB cable the phone answers on the
  IPv6 link-local address `fe80::1` on the new USB network interface the computer shows (in WSL with mirrored
  networking, `eth1` or similar; check with `ip -6 addr`); over Wi-Fi as `ovaltine-xxxx.local`
  (the hostname is made per phone at first boot) if mDNS works on your network:

  ```sh
  ssh -i ~/.ssh/weirdfish <user>@fe80::1%en7      # en7: the interface the phone's USB link got (ifconfig)
  ```

  A downloaded release was built without your key, so SSH is off (tested on 8.2, 2026-12-01: port 22 refused on the
  USB link). Images built after 8.2 have a switch for it: Settings > Privacy > Diagnostics > SSH. Paste the one
  line of your `.pub` file there (Add a key), then Turn on SSH and enter your passcode, or the phone's password when
  there is no passcode. It is key only, and your key logs in as `<user>`, not root. Turning it off is one tap. The
  switch has been tested on the computer only, not yet on a phone. On 8.2, put your public key in
  `/home/<user>/.ssh/authorized_keys` as `<user>`, not with sudo (`mkdir -p -m 700 ~/.ssh`, then the file with mode
  600; sshd and the Settings switch both need it to be yours), and run `sudo systemctl enable --now sshd` from a
  terminal on the phone or the serial console below.
- **USB serial console**: the phone also shows up as a serial port (`/dev/cu.usbmodem*` on a Mac, `/dev/ttyACM*` on
  Linux, a `COM` port in Windows Device Manager when the phone is not attached to WSL), 115200 baud. On a release
  image it asks for a login: `<user>` and the password you chose in the setup flow. There is no root login.
- `tools/phone-ssh` and `tools/phone-ser` are the developer's helpers; `phone-ssh` uses the development key and won't
  work with a release image as is.

`<user>` is the Unix account name chosen when the image was built (`PHONE_USER`, section 8.4). On the published
8.1 and 8.2 images it is `user` (home folder `/home/user`; `user` at the serial console login). A self-built image
uses the `PHONE_USER` you gave. It appears nowhere on screen; you meet it only in a terminal.

## 11. Updates

- **System packages**: the phone's update screen (pacman, with a snapshot before each update). Packages built for this
  phone (Hyprland, libcamera) are held so an update can't replace them with versions that lack the
  phone's patches.
- **Kernel**: build on the Mac, pack it with `tools/kernel-package`, copy it to the phone and install it with
  `sudo phone-kernel-update <package>`. It writes slot B only and keeps the previous kernel. Details and limits in
  [KERNEL-UPDATE.md](KERNEL-UPDATE.md). A real install with this tool has not run yet; the development phone gets its
  kernels from the developer's own scripts, which also write slot B only.
- **Shell and apps**: the shell lives in a git repository on the phone (`~/phone`). An update from the project's
  repository is planned and not built yet.

## 12. When something breaks: rollback and recovery

Weirdfish keeps btrfs snapshots: before every package update, before every agent action, and of every boot that came
up healthy.

- **Undo an agent action**: Undo on that turn in the Agents app. There is no button yet to roll back a package
  update from the phone's screen; use the Volume Up rollback below, or `snapper` over SSH.
- **Automatic rollback**: three failed boots in a row make the initramfs roll the root back to the last snapshot that
  booted. The broken root is kept aside. A freshly flashed phone has no such snapshot until its first good boot.
- **Rollback by hand**: hold **Volume Up** while powering on. Works on release images too.
- **Rescue shell**: on a development image, hold Volume Down while powering on for a root shell over USB serial and
  telnet at `172.16.42.1`. Release images don't have it.
- **The kernel doesn't boot**: slot A keeps the kernel from the last `flash-all`. From fastboot:
  `fastboot --set-active=a` then `fastboot reboot`.
- **Nothing boots**: the boot images can always be reflashed from fastboot. `tools/flash-all --release <folder>`
  (or `RELEASE=1 tools/flash-all` for your own build) reflashes everything, including a fresh root (your data on the phone is lost).

## 13. Going back to Android

Tested once, on 2026-12-01, on the development phone running Weirdfish 8.1 from WSL: Android (OxygenOS 12 A.09) came
back on slot A.

You need the four stock boot images of slot A. Take them from your section 5 backup (`boot_a.img`,
`vendor_boot_a.img`, `dtbo_a.img`, `vbmeta_a.img`). **If you have no backup**, take `boot.img`, `vendor_boot.img`,
`dtbo.img` and `vbmeta.img` out of the rollback zip's `payload.bin` (section 3) with a payload dumper, as in section 5
step 1; the test above used those images. Either way they must match the OxygenOS build still in `super`, A.09 for
anyone who followed this guide.

With the phone in fastboot, `tools/back-to-android` does it. It checks that the four files are boot, vendor_boot,
dtbo and vbmeta images and that the phone is a 10T, and prints every command. Nothing is written without `--run`:

```sh
tools/back-to-android --images backup/mine          # dry run: the plan
tools/back-to-android --images backup/mine --run    # boot_a.img ... (or the payload's boot.img ...) to slot A
```

Or by hand, from fastboot:

```sh
fastboot flash boot_a        backup/mine/boot_a.img          # or the payload's boot.img
fastboot flash vendor_boot_a backup/mine/vendor_boot_a.img   # or vendor_boot.img
fastboot flash dtbo_a        backup/mine/dtbo_a.img          # or dtbo.img
fastboot flash vbmeta_a      backup/mine/vbmeta_a.img        # or vbmeta.img
fastboot --set-active=a
fastboot erase userdata      # the Linux root
fastboot erase metadata
fastboot reboot
```

The erase replaces `fastboot -w`, which also tries to format `userdata` and from Ubuntu in WSL failed with
"make_f2fs failed with status 1" and "Cannot generate image for userdata" after the erase had worked. Either way the
phone then boots to OnePlus recovery and asks for a language: pick one, choose **Format data**, confirm, then
**Reboot**. Android starts at its "Hello" screen. (`--wipe format` makes the script use `fastboot -w`, for a computer
where `make_f2fs` works.) Tested: the 2026-12-01 run used `fastboot -w` and Format data. The script and the
`erase userdata` plus `erase metadata` pair have run only against a fake `fastboot` (`tools/test-back-to-android.sh`),
not yet on a phone.

This works because the port never writes `super` (Android's system, vendor and product) or slot A's firmware. If
Android boots and Settings > About device > Version says `CPH2417_11_A.09`, you are back on the build this guide
needs, and you don't need the rollback zip again. On another build, install the rollback zip from section 3 for a
clean OxygenOS 12.

If `persist`, `modemst1`, `modemst2` or `fsg` ever get damaged, flash that partition back from your own backup only.

**Relocking the bootloader** (`fastboot flashing lock`) wipes the phone again and needs every partition to be stock.
A single modified partition and the phone refuses to boot with a locked bootloader, which is the classic way to brick
a phone. Don't relock unless you are certain everything is stock.

**OnePlus's MSM download tool** (the Windows tool that reflashes a phone over Qualcomm's emergency download mode) is the
usual last resort for a bricked OnePlus. From public reports, the tool for the 10 series needs a OnePlus service
login that ordinary owners don't have. We have not tried it and could not confirm either way. Don't count on it.

## 14. Data that belongs to your phone only

Some data is made at the factory for one phone. Weirdfish reads it from your phone's own partitions and never ships
anyone else's. None of this has been checked on a second phone.

- **Wi-Fi and Bluetooth addresses**: read from your modem data at boot (`ovaltine-macs`). Nothing to do, as long as
  `modemst1`, `modemst2` and `fsg` are intact.
- **Sensor calibration**: on the first boot `ovaltine-sensor-registry` copies your phone's own from its `persist`
  partition, read-only, before the sensor service starts. If the accelerometer, compass, light or proximity sensor is
  missing after the first boot, run `sudo ovaltine-sensor-registry --check` and look at
  `journalctl -u ovaltine-sensor-registry`. UNTESTED: never run on a phone.
- **Haptics**: calibrated at every boot. Nothing to do.
- **Battery gauge**: the battery keeps its own learned capacity. If the percentage runs fast, one full charge and
  discharge lets it relearn.
- **Camera**: lens and focus calibration is read from each camera module. The colour tuning was done on one phone
  and may be a little off on yours.
- **Fingerprint**: you enrol your own fingers in Settings. Whether the reader needs per-phone calibration that a
  second phone would lack is not known.
- **Cellular identity** (IMEI, RF calibration): stays in `modemst1`, `modemst2` and `fsg`. The port doesn't write
  them.

## 15. Troubleshooting the install

| What happens | What to try |
|---|---|
| `fastboot devices` shows nothing | Another cable, a port straight on the Mac. Check the phone shows the fastboot screen, not the "fastbootd" recovery-style screen |
| `adb reboot bootloader` boots back into Android | The phone runs OxygenOS 14 or later on the active slot (section 3) |
| `flashing unlock` is refused | OEM unlocking is off, or you are in `fastbootd` rather than the bootloader's fastboot (section 4) |
| `fetch-firmware` or `install-firmware` stops on hash differences | Your phone isn't on CPH2417 A.09. Check the build (section 3), or use `--accept-other-build` knowing it's untried |
| The phone rebooted once on the first boot | Expected: the firmware install finished ([FIRMWARE.md](FIRMWARE.md)) |
| No sound, sensors, modem or GPU acceleration after the first boot | The firmware install failed: `journalctl -u ovaltine-firmware` and [FIRMWARE.md](FIRMWARE.md) |
| `flash-all` says `not in fastboot` | The phone isn't in the bootloader's fastboot mode, or more than one phone is attached and no serial is set |
| `flash-all` says `rootfs hash mismatch` or `boot images hash mismatch` | The image changed after it was built, or the build didn't finish. Build again. For a downloaded release use `--release <folder>` |
| `flash-all --release` says `checksum mismatch` or `doesn't match SHA256SUMS` | That file is damaged or incomplete: download it again. For `ovaltine-root.img`, delete it and run again to unpack it afresh |
| `flash-all` says `no or bad vendor_boot-release.img` | The kernel build didn't write the release boot image (section 8.3) |
| After flashing, the phone shows the OnePlus logo and returns to fastboot | The bootloader refused the kernel: check `vbmeta` and `dtbo` (section 7) and that both slots have the OxygenOS 12 firmware |
| The boot screen stays up, or the screen goes black after it | Wait five minutes on a first boot: the firmware copy runs for up to five, then the phone restarts once by itself. Then connect over USB (section 10) and look at `journalctl -b` and `systemctl --failed`. A boot screen that never leaves is usually missing GPU firmware: `journalctl -u ovaltine-firmware` |
| "The screen can't start" under the Weirdfish name | The GPU's firmware is missing, so the session was not started (images after 8.2). [FIRMWARE.md](FIRMWARE.md), "When the first-boot install fails"; `journalctl -t ovaltine-gpu-check` names the missing files |
| The phone keeps restarting | After three tries it rolls back by itself; hold Volume Up at power-on to roll back at once (section 12) |
| Sensors missing after the first boot | Section 14, "Sensor calibration" |

Problems on a running phone (blank home screen, Wi-Fi, sound, sensors, cameras, Waydroid):
[phone-seed/docs/TROUBLESHOOTING.md](../phone-seed/docs/TROUBLESHOOTING.md). It was written for the developer and the
on-phone agents, so some commands assume a development image.

## 16. Known gaps

What still stands between a stranger and a working install, as of 2026-12-01. Hardware faults on a running phone are
in [KNOWN-ISSUES.md](../KNOWN-ISSUES.md).

1. **A release image has been booted on one phone only.** Release 8.1, built from the public tree without firmware,
   was flashed to the development phone on 2026-11-25. It booted, first-boot setup was completed with a new password,
   SSH was off until it was turned on over the serial console, and a later firmware check found all 796 files in
   place. Faults it showed are in [KNOWN-ISSUES.md](../KNOWN-ISSUES.md). No USB root shells and the sensor
   calibration copy from `persist` were not checked one by one, and no other phone has run a release image.
   On 2026-12-01 the same phone went back to OxygenOS 12 and through this guide again, from Windows with WSL, to the
   corrected release 8.2. Checked on 2026-12-02:
   - the first-boot firmware copy (796 files, GPU firmware loaded, no crashes);
   - the setup flow (password, passcode, Wi-Fi, fingerprint page, wallpapers);
   - SSH off;
   - a login prompt, not a root shell, on the serial console;
   - the sensor calibration copied from `persist` (327 files);
   - all four sensors in `monitor-sensor`.

   The IMEI can't be compared from Linux: the modem reports one only with a SIM. The steps in this guide never write
   `modemst1`, `modemst2`, `fsg` or `persist`.
2. **The prebuilt packages are not in the repository** (`rootfs/pkgs/`, section 8.4). You build them from the recipes
   in `packages/` until a packages archive is published.
3. **Most steps have run only once, on one phone** (2026-12-01): going back to Android (section 13), the partition
   backup loop (section 5), firmware extraction over adb (section 6), the slot B sync and `tools/prepare-slots.sh`
   (section 7). Each needed a fix that is now in this guide or the scripts.
4. **Rollback and unlock depend on OnePlus**: the OxygenOS 12 rollback package and the local update app must still be
   available, and the rollback was tested only from OxygenOS 14 on a CPH2417.
5. **The user name is chosen when the image is built**, not on the phone (`PHONE_USER`, section 8.4). Release 8.1
   was built with the name `user` and booted with it.
6. **Agents get passwordless root** through `phone-sudo` once you turn Agents on (the first-boot setup asks, and
   Settings > Agents has the switch; turning it on needs your passcode or password). A release image ships without
   that rule, and turning Agents off removes it again. What stays on every image is a short fixed list of root
   actions for the phone's own features, such as installing updates ([SECURITY.md](../SECURITY.md)). The switch has
   not been tried on a phone yet.
7. **The build scripts expect macOS** for the Mac-side tools (`fetch-firmware --into-image`, the image build).
   Installing a downloaded release doesn't need them: the plain `fastboot` commands in section 9.1 flashed release
   8.1 from Linux and release 8.2 from Windows with WSL, and `tools/flash-all --release` runs the same steps on any of
   the three (not yet run on a phone). The image build runs in Docker and is meant to work on arm64
   Linux too, but only the Mac route has been run.
