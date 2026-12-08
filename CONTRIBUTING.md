# Contributing

Weirdfish is developed on a single OnePlus 10T (CPH2417). Test reports and patches from other OnePlus 10T devices are
welcome.

## Reports

Install and hardware reports from additional 10T devices—particularly CPH2413 (India), CPH2415 (Europe and global) and
PGP110 (China)—are needed: what worked, what failed, and the exact step where an issue occurred. Include:

- device model (`adb shell getprop ro.product.model` on Android, or Settings > About on Weirdfish);
- starting OxygenOS build;
- kernel build (`uname -v`) and, for installation issues, the section of [docs/INSTALL.md](docs/INSTALL.md);
- steps taken, expected behaviour and observed result;
- relevant logs: `journalctl -b`, `systemctl --failed`, and `journalctl -u ovaltine-firmware` for firmware issues.

Issue forms are provided for each report type: "Install report" for installation attempts (successful or failed),
"Bug report" for issues on a running system, and "Cellular test report" for SIM card testing following
[docs/SIM-TESTING.md](docs/SIM-TESTING.md).
`sudo phone-cellular report` collects modem state with IMEI, SIM identifiers and cell IDs stripped.

Report security vulnerabilities privately rather than in public issues: [SECURITY.md](SECURITY.md).

## Keep your phone's data out

Per-device partitions contain unique hardware identifiers, and proprietary firmware belongs to Qualcomm and OnePlus.
Never attach or paste:

- partition images, especially `persist`, `modemst1`, `modemst2` and `fsg`;
- firmware files, anything from `firmware-owner/`, or images containing extracted firmware;
- IMEI, IMSI, ICCID, phone numbers, serial numbers, Wi-Fi or Bluetooth MAC addresses, or Wi-Fi SSIDs;
- screenshots containing notifications, messages, accounts or location data.

Review logs before posting; kernel logs can contain hardware addresses.

## Patches

Patches of any size—from documentation fixes to kernel drivers—are accepted.

- **Kernel**: numbered patches in `kernel/patches/`, applied in order on top of the base kernel listed in
  [docs/INSTALL.md](docs/INSTALL.md) section 8.1. Device tree changes belong in `kernel/dts/`. Kernel contributions are
  GPL-2.0-only; patches intended for upstream Linux should follow upstream kernel conventions (`Signed-off-by` line and
  clear commit message).
- **Shell and apps**: `phone-seed/` is deployed to `~/phone` on the device. See [phone-seed/docs/](phone-seed/docs/)
  for shell, API, app and mod documentation. Personal customisations belong in mods rather than the base shell.
- **System**: systemd units, udev rules and scripts live in `rootfs/overlay/`; the root image build script is
  `rootfs/build-rootfs.sh`.
- **Packages**: recipes live in `packages/` and `camera-*`. Patches to upstream projects retain those projects'
  licences.
- Kernel patch provenance and upstreaming status: [kernel/patches/README.md](kernel/patches/README.md).
- All other project-authored code is MIT-licensed. Include an SPDX header at the top of new files
  (`# SPDX-License-Identifier: MIT`).

The pull request template requests what changed, why, and how it was tested: on hardware (model and kernel build),
build-only, or untested. All three are acceptable when stated explicitly.

### Writing

Documentation should be factual, direct and concise. State observed behaviour and measured results with dates. Mark
anything not run on a physical phone as UNTESTED. Do not claim support for features blocked by listed known issues.

### Before you open a pull request

```sh
tools/release/public-tree --scan-public
```

This checks published files for hardware addresses, IMEI-like numbers, private keys, tokens and personal paths, and must
report 0 blocking hits (CI runs the same check). Any new top-level file or folder intended for publication must also be
added to `tools/release/public-allow.txt`.

## Where things are

| Folder | Contents |
|---|---|
| `kernel/` | Patches against mainline Linux, device tree, kernel config and command line |
| `initramfs/` | Early boot program: boot splash, snapshot rollback, USB gadget |
| `rootfs/` | Root image build scripts, system overlay and release script |
| `phone-seed/` | Phone shell, built-in apps and on-phone documentation (`~/phone`) |
| `packages/`, `camera-*/` | Package recipes and camera helpers |
| `fingerprint/` | Fingerprint reader backend |
| `assistant/`, `research/` | Voice assistant build scripts; call voice graph generator |
| `keyboard/` | On-screen keyboard engine and UI |
| `tools/` | Host tools (Linux, WSL, macOS): flashing, firmware, kernel packaging, release checks |
| `docker/` | Build container definition |
| `docs/` | Install, agents, firmware, hardware status, kernel updates, porting ([docs/README.md](docs/README.md)) |

## Conduct

Keep discussions focused on technical issues and maintain respectful communication.
