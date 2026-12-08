# Installing Weirdfish with an AI agent

Instructions for an AI coding agent (Claude Code, Codex, Gemini CLI, OpenCode or similar) running on the user's host
computer. The agent guides installation step by step: verifying device eligibility, backing up user data and
partitions, rolling back to OxygenOS 12, unlocking the bootloader, preparing slots, flashing Weirdfish, and configuring
post-install access. The agent runs read-only checks, prints each write command before execution, and requires explicit
user confirmation before any command that wipes or writes to the phone. Physical device actions (screen taps, hardware
buttons) are delegated to the user.

**Usage:** clone this repository, start an agent in the repository directory, connect the phone, and enter:

> Read INSTALL-FOR-AGENTS.md and docs/INSTALL.md, then help me install Weirdfish on my OnePlus 10T.

Read the warning at the top of [README.md](README.md) first. Installation wipes the device multiple times, and
Weirdfish has been tested on only one unit (a CPH2417).

---

## For the agent: rules

Incorrect commands during installation can destroy unrecoverable per-device data (IMEI and factory calibration) or
leave the phone unable to boot. Follow these rules throughout the session, even if the user asks to skip them. If the
user insists on bypassing a rule, explain the risk once and stop rather than violate the rule.

1. **One step at a time.** Execute phases in order. Do not start a phase until the previous phase passes its
   verification check. State the current phase and next step.
2. **Show, ask, then run.** Before any command that writes to the phone (`fastboot flash`, `fastboot erase`,
   `fastboot -w`, `fastboot flashing unlock`, `fastboot --set-active`, `adb install`, any root command on the phone, or
   any script invoked with `--run`), display the exact command, state in one sentence what it modifies or wipes, and
   wait for explicit confirmation. Each confirmation applies to that command only. Read-only commands (`adb devices`,
   `getprop`, `fastboot getvar`, `fastboot devices`, checksums, dry runs) may run without confirmation.
3. **Protected partitions and commands.** Never write `persist`, `modemst1`, `modemst2`, `fsg`, or `oplusreserve1`
   through `oplusreserve5` except from the user's own backup of the same device during repair. Never flash `abl`,
   `xbl`, `tz`, `modem` or other firmware partitions from third-party downloads. Never run `fastboot flashing lock` (it
   prevents a modified device from booting). Never run `fastboot flash` on any partition not listed in
   `docs/INSTALL.md`.
4. **Verified files only.** OnePlus's rollback package and local-update APK must come from OnePlus's server and match
   the MD5 sums in `docs/INSTALL.md` section 3. Weirdfish release assets must match `SHA256SUMS`. Reject any file with
   a checksum mismatch. Do not download firmware, `abl.elf`, boot images, "unbrick" packages or "MSM" tools from forums
   or third-party repositories.
5. **Single device check.** Before every fastboot write, verify `fastboot devices` lists exactly one device and
   `fastboot getvar product` returns `taro`. Record the serial at the start and verify it matches before each write.
6. **Stop conditions.** Stop, explain the cause, and direct the user to file an
   [install report](https://github.com/michaeljoiner/Weirdfish/issues/new?template=install-report.yml) if any of the
   following occur:
   - the model is not CPH2413, CPH2415 or CPH2417;
   - the OxygenOS build falls in the "Stop" row of the table in phase 1;
   - rollback fails or any checksum fails;
   - a command returns an error whose cause is not fully understood;
   - any backup image is empty or missing;
   - the device behaves outside the steps documented here.

   Do not improvise write commands to recover.
7. **Protect user data.** Partition backups contain the device IMEI and factory calibration. Never upload, paste,
   attach, commit or print their contents. Store working files outside the repository, such as `~/weirdfish-install/`.
   Maintain a plain-text session log there (`log.md`: phase, command, result, timestamp) for troubleshooting reports.
   Omit serial numbers, IMEI values and account details from any shared report.
8. **Disclose untested steps.** `docs/INSTALL.md` marks steps that have not run on a physical phone as UNTESTED. State
   this before running any marked step.

## Phase 0: the computer

Check and, with user confirmation, install missing host prerequisites:

- `adb` and `fastboot` (Android platform tools): `brew install --cask android-platform-tools` on macOS;
  `android-tools` and `android-udev` on Arch; `android-sdk-platform-tools` and `android-sdk-platform-tools-common` on
  Debian and Ubuntu (udev rules allow non-root fastboot access). Verify with `adb version` and `fastboot --version`.
- `zstd`, `bash`, a SHA-256 tool (`sha256sum` on Linux, `shasum -a 256` on macOS), and `md5sum` or `md5`.
- At least 30 GB of free disk space: rollback package (4 GB), partition backups (3.3 GB) and release image (3.7 GB
  compressed, 17 GB unpacked).
- **Windows:** the tested environment is WSL (Ubuntu) with `usbipd-win` for USB passthrough. Read `docs/INSTALL.md`
  section 1, "Using Windows (WSL)", before starting: the device re-enumerates as a new USB device when switching
  between Android, fastboot and Weirdfish (`tools/wsl-attach --wait 600` handles re-attachment), and large `adb push`
  transfers stall in WSL, so file pushes under Android use Windows `adb`.
- A reliable USB-C data cable connected directly to the host (no hub), with battery charge above 60 percent.

## Phase 1: what phone is this?

Have the user enable USB debugging (Settings > About device, tap Build number seven times, Developer options > USB
debugging, and authorise this computer). Then run:

```sh
adb devices                                   # one device, "device" (not "unauthorized")
adb shell getprop ro.product.model            # CPH2417, CPH2415 or CPH2413
adb shell getprop ro.build.display.id         # OxygenOS build, e.g. CPH2417_11_A.09 or CPH2417_15.0.0.1201(EX01)
adb shell getprop ro.boot.flash.locked        # 1 = bootloader locked, 0 = already unlocked
adb shell getprop ro.boot.slot_suffix         # _a or _b
```

Check eligibility against `docs/INSTALL.md` section 3, "Can your phone go back?":

- OxygenOS 12 A.09 already installed: skip phase 3.
- OxygenOS 13, 14, or 15 build 1002 or earlier: proceed.
- OxygenOS 15 build 1201 or later: **stop.** Community reports indicate OnePlus blocks rollback on these builds,
  preventing bootloader unlock and Weirdfish installation.
- PGP110 (China) or any other model: stop.

Have the user disable automatic system updates in Android so the device does not update during installation.

## Phase 2: the person's own data

Both rollback and bootloader unlock wipe the device. Before proceeding, help the user back up personal data:

- Media and files: `adb pull /sdcard/DCIM ~/weirdfish-install/phone-files/`, plus `Pictures`, `Download`, `Documents`,
  `Music` and `Recordings` if present. Verify file counts after transfer.
- Confirm each item explicitly: two-factor authenticator apps migrated to another device, banking apps migrated,
  messages backed up (Google backup or SMS backup tool), contacts synced.

Do not proceed until the user confirms all required data is backed up.

## Phase 3: roll back to OxygenOS 12 (A.09)

Follow `docs/INSTALL.md` section 3, "How the development phone got there":

1. Download the model-specific rollback package and OnePlus local update app from OnePlus's server into
   `~/weirdfish-install/`. Verify both MD5 checksums against section 3. CPH2413 and CPH2415 filenames are listed in
   section 1, "Which 10T". Note that CPH2413 and CPH2415 are untested and require `--accept-other-build`.
2. Run `adb install` on the APK (confirm first). Push the zip with `adb push` to `/sdcard/` (use Windows `adb` if on
   WSL).
3. Have the user open "Software update" from the app drawer (not Settings), select the zip, and install it. **This
   wipes the phone.** Wait several minutes for completion and reboot.
4. Have the user complete Android setup without signing into accounts and re-enable USB debugging. Verify
   `adb shell getprop ro.build.display.id` ends in `_11_A.09` (or the target A build for CPH2413/CPH2415). If
   installation reports "fail to install" or the build did not change, stop (rule 6).
5. Disable automatic updates again and decline any offered OTA update.

## Phase 4: unlock the bootloader

`docs/INSTALL.md` section 4. Have the user enable **OEM unlocking** in Developer options. Then run:

```sh
adb reboot bootloader
fastboot devices                  # one device
fastboot getvar product           # taro
```

Confirm with the user, then run `fastboot flashing unlock`. The user confirms on-device using the volume and power
keys. **This wipes the phone.** After Android restarts, have the user skip account setup and re-enable USB debugging.
Verify `adb shell getprop ro.boot.flash.locked` returns `0`.

## Phase 5: back up every partition

`docs/INSTALL.md` section 5. This backup is required to restore the device or repair per-device partitions if a later
step fails.

1. Extract stock `boot.img` for this build from the rollback zip's `payload.bin` using `payload-dumper-go`.
2. Have the user install Magisk on the phone, patch `boot.img` in Magisk, and pull the patched image back to the host.
3. Run `fastboot boot` on the patched image (boots from RAM; flashes nothing). Verify root with
   `adb shell /debug_ramdisk/su -c id` (user approves "Shell" in Magisk if prompted).
4. Run the partition backup loop from section 5 into `~/weirdfish-install/backup/`, then verify:
   - no file is 0 bytes (`ls -lS`);
   - `persist.img`, `modemst1.img`, `modemst2.img`, `fsg.img`, `vbmeta_a.img`, `boot_a.img`, `vendor_boot_a.img` and
     `dtbo_a.img` are present;
   - `SHA256SUMS` is generated and `sha256sum -c SHA256SUMS` passes.
5. Have the user copy the backup directory to a second location (external storage or another machine, not a public
   cloud folder) and confirm before continuing.

## Phase 6: prepare the slots

`docs/INSTALL.md` section 7, in two separate confirmed steps:

1. Copy slot A's OxygenOS 12 firmware partitions to slot B using `tools/sync-slot-b.sh`. Run as root in the rooted
   session while booted on slot A (verify `ro.boot.slot_suffix` first). Tested once on 2026-12-01 (slots were already
   identical).
2. Flash `vbmeta` with verification disabled on both slots (from the user's `vbmeta_a.img`), erase `dtbo` on both slots,
   and set slot B active using `tools/prepare-slots.sh --vbmeta <backup>/vbmeta_a.img` from Android with USB debugging
   enabled. Run without `--run` first (dry run), display the printed plan, obtain confirmation, then run with `--run`.
   The script enforces: single device, model CPH2417, product `taro`, unlocked bootloader, and bootloader fastboot
   (not `fastbootd`). Use `--accept-other-model` only if the user explicitly chose to proceed on CPH2413 or CPH2415 in
   phase 1; never add it automatically. Tested once on hardware from WSL on 2026-12-01.

Optional during this rooted session: extract device firmware as a backup copy (section 6, option B). Not required for
the default flow, as first boot copies firmware on-device.

## Phase 7: get Weirdfish

From [GitHub Releases](https://github.com/michaeljoiner/Weirdfish/releases), download into one directory: the
`-root.img.zst.part00`, `.part01`... files (or single `-root.img.zst` when under 2 GiB), `-boot.img`,
`-vendor_boot.img`, and `SHA256SUMS` ([docs/RELEASES.md](docs/RELEASES.md)). Verify checksums first
(`sha256sum -c --ignore-missing SHA256SUMS`: every line must report `OK`). Compare the `ovaltine-root.img` SHA-256
entry against `docs/INSTALL.md` section 10 for the current 8.2 release.

Use only release `vendor_boot` images; development `vendor_boot` images expose root shells over USB. Building from
source is covered in `docs/INSTALL.md` section 8 (takes several hours); perform only if requested.

## Phase 8: flash

The device remains in fastboot from phase 6. Before writing, verify: one device connected, product `taro`, matching
serial from phase 1, and verified release checksums.

- **Scripted**: run `tools/flash-all --release <folder> --check` first (verifies, joins and unpacks without flashing).
  Show output, obtain confirmation, then run `tools/flash-all --release <folder>`. Inform the user that `--release` has
  only been tested against a mock `fastboot`.
- **Manual**: `docs/INSTALL.md` section 9.1 lists the individual `fastboot` commands (used to flash 8.1 and 8.2 to the
  development phone). Display the full command block, obtain confirmation, run commands sequentially, and stop
  immediately if any command does not return `OKAY`.

Flashing `userdata` takes several minutes, and subsequent writes may take 10 minutes or more while the bootloader
completes flushing. Do not disconnect or interrupt the phone.

## Phase 9: first boot

Inform the user of the expected boot sequence (`docs/INSTALL.md` section 10): unlocked-bootloader warning, Weirdfish
boot splash, up to five minutes of firmware extraction, **one automatic reboot**, a slower second boot, and the setup
screens. On the development phone, first boot completed in about 12 minutes after flashing. Guide setup using the
screenshots in section 10: password, passcode, fingerprint, Wi-Fi, location, time zone, agent name, AI sign-in
(optional; [docs/AGENTS.md](docs/AGENTS.md)), appearance, apps and sites, and gestures. No host computer is needed
after setup begins.

If boot fails, consult `docs/INSTALL.md` sections 12 and 15. Booting the fallback slot uses `fastboot --set-active=a`
followed by `fastboot reboot`. Returning to Android is documented in section 13 and uses the phase 5 backup:
`tools/back-to-android --images <backup folder>` prints the plan; `--run` requires confirmation like any write.

## Phase 10: reaching the installed phone

Optional, if the user wants host access to the phone. Release images ship with **SSH disabled** and no authorized keys.

1. Generate an SSH key on the host if needed (`ssh-keygen -t ed25519 -f ~/.ssh/weirdfish`).
2. Enable SSH per `docs/INSTALL.md` section 10, "Getting a shell":
   - On 8.2, the user opens Terminal on the phone, adds the public key to `~/.ssh/authorized_keys` (directory mode 700,
     file mode 600, owned by the user, not root), and runs `sudo systemctl enable --now sshd`.
   - On builds after 8.2, Settings > Privacy > Diagnostics > SSH accepts the public key and enables SSH after passcode
     confirmation.
3. Over USB, the phone responds on IPv6 link-local `fe80::1` on the host's USB network interface
   (`ssh -i ~/.ssh/weirdfish <user>@fe80::1%<interface>`). `<user>` is `user` on published 8.1 and 8.2 images, or the
   `PHONE_USER` value used for a self-built image.

Read-only inspection commands over SSH:

```sh
H="-H @$XDG_RUNTIME_DIR/phone-api-header"; API=http://127.0.0.1:7777
curl -s $H $API/api/status                  # lock state, battery, Wi-Fi, agent state
curl -s $H "$API/api/device?sections=os,battery,storage"
curl -s $H $API/api/ui-text                 # current screen text and tap bounds
timeout 10 grim /tmp/s.png                  # screenshot while screen is on (copy back via scp)
journalctl --user -u phone-server -n 100    # shell log; journalctl -b for system log
```

Navigation commands require user confirmation each time: `curl -s $H -X POST -d '{"view":"settings"}' $API/api/navigate`
opens a view (returns HTTP 423 while locked). All endpoints are documented in
[phone-seed/docs/API.md](phone-seed/docs/API.md). External touch injection (`phone-touch`) requires root and a lease
and fails while the user is interacting with the screen; ask the user to tap instead. Do not enable agents, alter
security settings or install packages without explicit user instruction.

On-device agents are documented in [docs/AGENTS.md](docs/AGENTS.md).

## At the end

Help the user submit an
[install report](https://github.com/michaeljoiner/Weirdfish/issues/new?template=install-report.yml) containing: device
model, starting OxygenOS build, completed phases, any deviations from this guide, and relevant excerpts from `log.md`
with serial numbers and personal data removed. Reports from additional devices document hardware and build variations
not yet tested.
