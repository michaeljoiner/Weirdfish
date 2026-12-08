# Contributing

Thanks for looking. Weirdfish is a small project with one development phone, so help from anyone with a OnePlus 10T
counts for a lot.

## Reports

The most useful thing right now is a report from someone who tried Weirdfish on their own 10T, especially a CPH2413
(India), CPH2415 (Europe and global) or PGP110 (China): what worked, what didn't, and the exact step where it
stopped. Please include:

- the model (`adb shell getprop ro.product.model` on Android, or Settings > About on Weirdfish);
- the OxygenOS build you started from;
- the kernel build (`uname -v`) and, for install problems, the section of [docs/INSTALL.md](docs/INSTALL.md);
- what you did, what you expected, and what happened;
- relevant logs: `journalctl -b`, `systemctl --failed`, `journalctl -u ovaltine-firmware` for firmware problems.

The issue page has a form for each kind of report: "Install report" for an install, whether it worked or not;
"Bug report" for a fault on a running phone. For a SIM card test, follow [docs/SIM-TESTING.md](docs/SIM-TESTING.md)
and use the "Cellular test report" form.
`sudo phone-cellular report` gathers the modem state with the IMEI, SIM numbers and cell IDs removed.

Security problems go privately, not in public issues: [SECURITY.md](SECURITY.md).

## Keep your phone's data out

Some data on your phone is unique to it, and some files belong to Qualcomm and OnePlus. Never attach or paste:

- partition images, above all `persist`, `modemst1`, `modemst2`, `fsg`;
- firmware files, or anything from `firmware-owner/` or an image you put firmware into;
- your IMEI, IMSI, ICCID, phone number, serial numbers, Wi-Fi or Bluetooth addresses, Wi-Fi names;
- screenshots that show notifications, messages, accounts or places.

Read a log before you paste it. Kernel logs can hold hardware addresses.

## Patches

Patches are welcome, from a one-line doc fix to a driver.

- **Kernel**: numbered patches in `kernel/patches/`, applied in order on the base kernel named in
  [docs/INSTALL.md](docs/INSTALL.md) section 8.1. Device tree changes go in `kernel/dts/`. Kernel work is
  GPL-2.0-only, and patches meant for upstream Linux should follow the kernel's own rules (a `Signed-off-by` line
  and a clear commit message).
- **Shell and apps**: `phone-seed/` is what lives in `~/phone` on the phone. The guides in
  [phone-seed/docs/](phone-seed/docs/) explain the shell, the API, apps and mods. A change that only suits you
  belongs in a mod, not in the stock shell.
- **System**: services, udev rules and scripts are in `rootfs/overlay/`; the image build is `rootfs/build-rootfs.sh`.
- **Packages**: recipes in `packages/` and the `camera-*` folders. Patches to other projects carry those projects'
  licences.
- Where each kernel patch comes from, and the upstreaming plan: [kernel/patches/README.md](kernel/patches/README.md).
- Everything else of this project's own is MIT. Add an SPDX line at the top of new files
  (`# SPDX-License-Identifier: MIT`).

The pull request template asks what you changed, why, and how you tested it: on a phone (which model and kernel), in the
build only, or not at all. All three are fine, as long as it is clear which.

### Writing

Docs are plain and direct. Say what happens and what was measured, with dates. Mark anything that has not run on a
phone as UNTESTED. Don't promise a feature that depends on something in the "doesn't work" lists.

### Before you open a pull request

```sh
tools/release/public-tree --scan-public
```

It checks the files that would be published for hardware addresses, IMEI-like numbers, keys, tokens and personal
paths, and must report 0 blocking (CI runs the same check). A new top-level file or folder must also be added to
`tools/release/public-allow.txt`, or the next release tree leaves it out.

## Where things are

| Folder | What |
|---|---|
| `kernel/` | patches against mainline Linux, the device tree, config and command line |
| `initramfs/` | the early boot program: boot screen, rollback, USB gadget |
| `rootfs/` | the image build scripts, the system overlay, the release script |
| `phone-seed/` | the shell, apps and on-phone guides (`~/phone` on the phone) |
| `packages/`, `camera-*/` | package recipes and the camera helpers |
| `fingerprint/` | the fingerprint reader backend |
| `assistant/`, `research/` | the voice assistant build; the call voice image generator |
| `keyboard/` | the on-screen keyboard engine |
| `tools/` | tools that run on your computer (Linux, WSL or a Mac): flashing, firmware, kernel packages, release checks |
| `docker/` | the build container |
| `docs/` | install, agents, firmware, hardware status, kernel updates, porting ([docs/README.md](docs/README.md)) |

## Conduct

Be decent to each other. Assume good faith, keep criticism about the work, and remember everyone here is doing this
in their spare time.
