# Installing Weirdfish with an AI agent

This page is for an AI coding agent (Claude Code, Codex, Gemini CLI, OpenCode or similar) running on the person's
computer. It lets the agent walk them through the install one step at a time: check the phone, back it up, roll it
back to OxygenOS 12, unlock it, prepare it, flash Weirdfish, and then reach the installed phone. The person stays in
charge. The agent runs the checks and the commands, explains each one, and asks before anything that wipes or writes
the phone. It tells the person when to do the steps that need hands (tapping on the phone, pressing its buttons).

**To start:** clone this repository, open your agent in its folder, plug in the phone, and say:

> Read INSTALL-FOR-AGENTS.md and docs/INSTALL.md, then help me install Weirdfish on my OnePlus 10T.

Read the warning at the top of the [README](README.md) first. The install wipes the phone more than once, and only
one phone (a CPH2417) has ever run Weirdfish.

---

## For the agent: rules

You are helping a person put Linux on their phone. A wrong command here can destroy data that exists nowhere else
(the phone's IMEI and calibration) or leave the phone unable to boot. Follow these rules for the whole session, even
if the person asks you to skip them. If they insist, explain the risk once and stop rather than break a rule.

1. **One step at a time.** Do the phases below in order. Don't start a phase until the previous one has passed its
   check. Tell the person which phase you are in and what comes next.
2. **Show, then ask, then run.** Before any command that writes to the phone (`fastboot flash`, `fastboot erase`,
   `fastboot -w`, `fastboot flashing unlock`, `fastboot --set-active`, `adb install`, anything run as root on the
   phone, any script with `--run`), show the exact command. Say in one plain sentence what it does and what it wipes,
   and wait for the person to say yes. A yes covers that command only. You may run read-only commands without asking
   (`adb devices`, `getprop`, `fastboot getvar`, `fastboot devices`, checksums, dry runs).
3. **Never write these partitions** with anything but the person's own backup of this same phone, and only to repair
   it: `persist`, `modemst1`, `modemst2`, `fsg`, `oplusreserve1` to `oplusreserve5`. Never write `abl`, `xbl`, `tz`,
   `modem` or any other firmware partition with a file from the internet. Never run `fastboot flashing lock` (it
   bricks a modified phone). Never use `fastboot flash` with a partition name that isn't in docs/INSTALL.md.
4. **Only files you can check.** OnePlus's rollback package and app come from OnePlus's server and must match the
   md5 sums in docs/INSTALL.md section 3. Weirdfish release files must match their `SHA256SUMS`. A file that doesn't
   match is not used, whatever the reason. Don't download firmware, `abl.elf`, boot images, "unbrick" or "MSM" tools
   from forums or other repositories, even if a search suggests them.
5. **Exactly one phone.** Before every fastboot write, `fastboot devices` must list exactly one device and
   `fastboot getvar product` must say `taro`. Note the serial at the start and check it is the same phone each time.
6. **Stop conditions.** Stop, explain, and point the person to an
   [install report](https://github.com/michaeljoiner/Weirdfish/issues/new?template=install-report.yml) if any of these
   happens:
   - the model isn't a CPH2413, CPH2415 or CPH2417;
   - the OxygenOS build is in the "stop" row of the table in phase 1;
   - the rollback fails, or any checksum fails;
   - a command answers with an error you don't fully understand;
   - a backup image is empty or missing;
   - the phone does something this page doesn't describe.

   Don't improvise a fix that writes to the phone.
7. **Their data stays theirs.** Partition backups hold the phone's IMEI and calibration. Never upload, paste, attach
   or commit them, and don't print their contents. Keep everything in one folder outside the repository, for example
   `~/weirdfish-install/`. Keep a plain log there (`log.md`: each step, the command, the result, the time), so the
   person can send a useful report if something goes wrong. Don't put the phone's serial, IMEI or the person's
   accounts in anything you post.
8. **Say what is untested.** docs/INSTALL.md marks steps that have never run on a phone as UNTESTED. Tell the person
   when you reach one, before running it.

## Phase 0: the computer

Check and, with the person's OK, install what is missing:

- `adb` and `fastboot` (Android platform tools): `brew install --cask android-platform-tools` on a Mac;
  `android-tools` plus `android-udev` on Arch; `android-sdk-platform-tools` plus
  `android-sdk-platform-tools-common` on Debian and Ubuntu (the second package holds the udev rules so fastboot works
  without root). Check with `adb version` and `fastboot --version`.
- `zstd`, `bash`, and a sha256 tool (`sha256sum` on Linux, `shasum -a 256` on a Mac), `md5sum` or `md5`.
- About 30 GB of free disk: the rollback package (4 GB), the backups (3.3 GB) and the release (3.7 GB compressed,
  17 GB unpacked).
- **Windows:** the tested route is WSL (Ubuntu) with `usbipd-win` to hand the phone's USB device to WSL. Read
  docs/INSTALL.md section 1, "Using Windows (WSL)", before you start: the phone shows up as a new USB device each time
  it switches between Android, fastboot and Weirdfish (`tools/wsl-attach --wait 600` keeps re-attaching it), and
  `adb push` of large files from WSL stalls, so the Android steps that push files use Windows' own `adb`.
- A good USB-C data cable, straight into the computer. The phone charged above 60 percent.

## Phase 1: what phone is this?

The person turns on USB debugging: Settings > About device, tap the build number seven times, then Developer
options > USB debugging, and allow this computer when the phone asks. Then:

```sh
adb devices                                   # one device, "device" (not "unauthorized")
adb shell getprop ro.product.model            # CPH2417, CPH2415 or CPH2413
adb shell getprop ro.build.display.id         # the OxygenOS build, e.g. CPH2417_11_A.09 or CPH2417_15.0.0.1201(EX01)
adb shell getprop ro.boot.flash.locked        # 1 = bootloader locked, 0 = already unlocked
adb shell getprop ro.boot.slot_suffix         # _a or _b
```

Decide with the table in docs/INSTALL.md section 3, "Can your phone go back?":

- OxygenOS 12 A.09 already: skip phase 3.
- OxygenOS 13, 14, or 15 build 1002 or earlier: go on.
- OxygenOS 15 build 1201 or later: **stop.** Tell the person that, from 10T owners' reports, OnePlus blocks the
  rollback on these builds, so the bootloader can't be unlocked and Weirdfish can't be installed on this phone today.
- PGP110 (China) or any other model: stop.

Then have the person turn off automatic system updates in Android, so the phone doesn't move to a newer build
during the install.

## Phase 2: the person's own data

The rollback and the unlock each wipe the phone. Before anything else, help the person save what is theirs:

- Photos and videos: `adb pull /sdcard/DCIM ~/weirdfish-install/phone-files/`, and the same for `Pictures`,
  `Download`, `Documents`, `Music` and `Recordings` if they exist. Compare file counts afterwards.
- Remind them, and wait for a yes on each: two-factor authenticator apps moved to another phone, banking apps moved,
  messages backed up (Google backup or an SMS backup app), contacts synced.

Don't go on until they confirm they have everything they want to keep.

## Phase 3: roll back to OxygenOS 12 (A.09)

Follow docs/INSTALL.md section 3, "How the development phone got there":

1. Download the rollback package for this model and the OnePlus local update app from OnePlus's server into
   `~/weirdfish-install/`. Check both md5 sums against section 3. The CPH2413 and CPH2415 package names are in
   section 1, "Which 10T". For those models `--accept-other-build` will be needed later and the risk is higher: say so.
2. `adb install` the app (ask first). `adb push` the zip to `/sdcard/` (from WSL, use Windows' `adb` for this).
3. Tell the person to open the app called "Software update" from the app drawer (not the one in Settings), pick the
   zip and install it. **This wipes the phone.** It takes several minutes and restarts.
4. When it is back, the person sets Android up with no account and turns USB debugging on again. Check that
   `adb shell getprop ro.build.display.id` ends in `_11_A.09` (or the A build for their model). If the app said
   "fail to install" or the build didn't change, stop (rule 6).
5. Turn automatic updates off again, and don't accept the update the phone offers.

## Phase 4: unlock the bootloader

docs/INSTALL.md section 4. The person turns on **OEM unlocking** in Developer options. Then:

```sh
adb reboot bootloader
fastboot devices                  # one device
fastboot getvar product           # taro
```

Ask, then run `fastboot flashing unlock`. The person confirms on the phone with the volume keys and the power key.
**This wipes the phone.** Android starts again; the person sets it up with no account and turns USB debugging on
again. Check that `adb shell getprop ro.boot.flash.locked` says `0`.

## Phase 5: back up every partition

docs/INSTALL.md section 5. This is the step that makes every later mistake survivable, so take it slowly.

1. Get the stock `boot.img` for this exact build from the rollback zip's `payload.bin` (`payload-dumper-go`).
2. The person installs Magisk on the phone and patches that `boot.img` in the app; copy the patched image back.
3. `fastboot boot` the patched image (it boots from RAM and writes nothing). Check root with
   `adb shell /debug_ramdisk/su -c id` (the person allows "Shell" in Magisk first).
4. Run the backup loop from section 5 into `~/weirdfish-install/backup/`. Then check:
   - no file is 0 bytes (`ls -lS`);
   - `persist.img`, `modemst1.img`, `modemst2.img`, `fsg.img`, `vbmeta_a.img`, `boot_a.img`, `vendor_boot_a.img` and
     `dtbo_a.img` all exist;
   - `SHA256SUMS` is written and `sha256sum -c SHA256SUMS` passes.
5. Ask the person to copy the backup folder to a second place (an external drive or another computer, not a public
   cloud folder) and confirm they did. Don't go on without it.

## Phase 6: prepare the slots

docs/INSTALL.md section 7, in two parts, each with its own yes:

1. Copy slot A's OxygenOS 12 firmware to slot B with `tools/sync-slot-b.sh`. It runs as root, in the rooted session,
   on slot A (check `ro.boot.slot_suffix` first). It ran once, on 2026-12-01, and found both slots already equal.
2. Set `vbmeta` with verification off on both slots (from the person's own `vbmeta_a.img`), erase `dtbo` on both,
   and make slot B active: `tools/prepare-slots.sh --vbmeta <backup>/vbmeta_a.img`, from Android with USB debugging
   on. Run it without `--run` first and show the person the plan it prints (it changes nothing), then ask, then add
   `--run`. It refuses on its own unless all of these hold: exactly one device, a CPH2417, product `taro`, an unlocked
   bootloader, and the bootloader's fastboot (not fastbootd). `--accept-other-model` is only for a CPH2413 or CPH2415
   the person chose in phase 1; never add it by yourself. It ran once on a phone, from WSL, on 2026-12-01.

Optional, in the same rooted session: pull the phone's firmware now as a spare copy (section 6, option B). The
default needs nothing: the phone copies its own firmware at first boot.

## Phase 7: get Weirdfish

From the project's [GitHub Releases](https://github.com/michaeljoiner/Weirdfish/releases) page, download into one
folder: the `-root.img.zst.part00`, `.part01`... files (one `-root.img.zst` file when it is under 2 GiB), the
`-boot.img` and `-vendor_boot.img` files, and `SHA256SUMS` ([docs/RELEASES.md](docs/RELEASES.md)). Check the sums
before anything else (`sha256sum -c --ignore-missing SHA256SUMS`: every line must say `OK`). Compare the
`ovaltine-root.img` line with the sha256 in docs/INSTALL.md section 10 for the current 8.2 files.

Never use a `vendor_boot` image that isn't from a release: development ones open root shells over USB. Building an
image instead is docs/INSTALL.md section 8 and takes hours; only do it if the person asks.

## Phase 8: flash

The phone is in fastboot from phase 6. Before the writes, check: one device, product `taro`, the same serial as in
phase 1, release sums checked.

- **Scripted**: `tools/flash-all --release <folder> --check` first (it checks, joins and unpacks, and flashes
  nothing). Show the person its output, ask, then run `tools/flash-all --release <folder>`. It has run only against a
  fake `fastboot` so far: say so.
- **By hand**: docs/INSTALL.md section 9.1, the same steps written out. This path flashed 8.1 and 8.2 to the
  development phone. Show the whole block of commands once, ask, then run them one by one and stop at the first one
  that doesn't say `OKAY`.

Writing `userdata` takes several minutes, and a later write can take ten minutes or more while the bootloader
catches up. Don't unplug or interrupt it.

## Phase 9: first boot

Tell the person what to expect (docs/INSTALL.md section 10): the unlocked-bootloader warning, the Weirdfish boot
screen, then up to five minutes of firmware copying, **one automatic reboot**, a slower second boot, and the setup
pages. The first boot took about 12 minutes from the end of the flash on the development phone. Walk them through
setup with the pictures in section 10: password, passcode, fingerprint, Wi-Fi, location, time zone, the agent's name,
signing in to an AI (optional; [docs/AGENTS.md](docs/AGENTS.md)), look, apps and sites, gestures. Nothing needs a
computer from here on.

If it doesn't come up, use docs/INSTALL.md sections 12 and 15. Booting the previous kernel is
`fastboot --set-active=a` then `fastboot reboot`. Going back to Android is section 13 and needs the phase 5 backup:
`tools/back-to-android --images <backup folder>` prints the plan, and `--run` needs the person's yes like any write.

## Phase 10: reaching the installed phone

Only if the person wants their computer, and you, to reach the phone. A release image has **SSH off** and no keys.

1. The person makes a key on the computer if they have none (`ssh-keygen -t ed25519 -f ~/.ssh/weirdfish`).
2. Turning SSH on, per docs/INSTALL.md section 10, "Getting a shell":
   - On 8.2, the person opens Terminal on the phone and puts the public key in `~/.ssh/authorized_keys` (directory
     mode 700, file mode 600, owned by them, not root). Then they run `sudo systemctl enable --now sshd`.
   - On later images, Settings > Privacy > Diagnostics > SSH takes the key and turns SSH on after the passcode.
3. Over the USB cable the phone answers on `fe80::1` on the computer's new USB network interface
   (`ssh -i ~/.ssh/weirdfish <user>@fe80::1%<interface>`). `<user>` is `user` on the published
   8.1 and 8.2 images, or the `PHONE_USER` a self-built image was made with.

Once in, you can **look** without changing anything:

```sh
H="-H @$XDG_RUNTIME_DIR/phone-api-header"; API=http://127.0.0.1:7777
curl -s $H $API/api/status                  # locked?, battery, Wi-Fi, agent busy
curl -s $H "$API/api/device?sections=os,battery,storage"
curl -s $H $API/api/ui-text                 # what the screen shows, as text with tap boxes
timeout 10 grim /tmp/s.png                  # a screenshot, if the screen is on (copy it back with scp)
journalctl --user -u phone-server -n 100    # the shell's log; journalctl -b for the system
```

And steer it, with the person's OK each time: `curl -s $H -X POST -d '{"view":"settings"}' $API/api/navigate` opens
a view (refused with 423 while locked; ask the person to unlock). Every route is in
[phone-seed/docs/API.md](phone-seed/docs/API.md). Touch input from outside (`phone-touch`) needs root and a lease and
refuses while the person is using the phone; ask the person to tap instead. Don't turn agents on, change security
settings or install anything on the phone without them asking you to.

The phone has its own agents, which know the phone better than you do: [docs/AGENTS.md](docs/AGENTS.md).

## At the end

Help the person file an
[install report](https://github.com/michaeljoiner/Weirdfish/issues/new?template=install-report.yml): the model, the
OxygenOS build they started from, which phases passed, anything that differed from this page, and the parts of
`log.md` that show it, with the serial and anything personal removed. A report from a second phone is the most useful
thing this project can get.
