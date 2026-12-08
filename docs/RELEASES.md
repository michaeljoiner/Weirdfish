# Releases

Release 8.2 is the first published release, a developer preview. This page says what each release contains and how
to check it. Before publication the 8.2 root image was rebuilt on 2026-12-01, because the first build had no kernel
modules (the rebuilt image was flashed and booted on a wiped phone the same day, [INSTALL.md](INSTALL.md), section
10), and again with later fixes on 2026-12-04: the current files unpack to an `ovaltine-root.img` with sha256
`5862e165bb752011bb4e1cb1cf27858784ac9ac52c33e9b572efed29b3dd9c7f`. The boot and vendor_boot images did not change.

## What a release contains

Releases are tagged `v<version>` (for example `v0.1.0`). Until a release image has been booted on more than one
phone, every release is marked as a pre-release and called a developer preview in its title.

| File | What it is |
|---|---|
| `weirdfish-<version>-root.img.zst` | The root filesystem, compressed with zstd. Flashed to `userdata`. Over 2 GiB it comes in parts, `.zst.part00`, `.zst.part01` and so on (below) |
| `weirdfish-<version>-boot.img` | The kernel boot image. Flashed to `boot_a` and `boot_b` |
| `weirdfish-<version>-vendor_boot.img` | The release `vendor_boot` image (no USB root shells). Flashed to `vendor_boot_a` and `vendor_boot_b` |
| `ovaltine-source-<date>.tar` | The complete corresponding GPL and LGPL source for this build ([SOURCE.md](SOURCE.md)). Never left out |
| `SHA256SUMS` | A SHA-256 sum for every file above, plus the joined `.zst` and the unpacked `ovaltine-root.img` |

GitHub limits each release file to 2 GiB, so a root image that compresses to more is split into 2000 MiB parts
(`split -b 2000M -d -a 2`). Release 8.2 has two: `weirdfish-8.2-root.img.zst.part00` (2000 MiB) and `.part01`
(1.57 GiB). The image is compressed with `zstd -12 --long=27`; a plain `zstd -d` unpacks it.

No release contains Qualcomm or OnePlus firmware. Each phone copies its own on first boot ([FIRMWARE.md](FIRMWARE.md)).

## Checking a download

Put every file in one folder, then:

```sh
sha256sum -c --ignore-missing SHA256SUMS          # Linux
shasum -a 256 -c --ignore-missing SHA256SUMS      # macOS
```

Every line must end in `OK`. If one doesn't, download that file again, and don't flash anything until all of them
match. `--ignore-missing` skips the lines for the joined `.zst` and `ovaltine-root.img`, which you make next:

```sh
cat weirdfish-<version>-root.img.zst.part* > weirdfish-<version>-root.img.zst   # only if the release has parts
zstd -d weirdfish-<version>-root.img.zst -o ovaltine-root.img                  # sparse; about 4.2 GB used for 8.2
sha256sum -c --ignore-missing SHA256SUMS                                        # now those lines say OK too
```

`part*` sorts in order (`part00`, `part01`, ...). On Windows use WSL, or `copy /b part00 + part01 out` in `cmd`;
never PowerShell's `Get-Content` or `>`, which change binary data. Tested on the 8.2 files: joined and unpacked, the
image matched the build's sum.

`SHA256SUMS` is not signed yet. Signing it with the project key planned for the package repository
([ROADMAP.md](../ROADMAP.md), section 2) is a follow-up. Until then the sums catch a broken download, not a file
someone replaced.

## Flashing a release

- **Any of Linux, macOS or WSL**: `tools/flash-all --release <folder>` from this repository, with every release
  file in that folder ([INSTALL.md](INSTALL.md), section 9). It checks the sums, joins the parts, unpacks the image,
  checks it again and flashes. `--check` does everything but the flash. Tested with a fake `fastboot` only so far.
- **By hand**: the plain `fastboot` commands in [INSTALL.md](INSTALL.md), section 9.1. That is how 8.1 and 8.2 were
  flashed.
- **Windows**: the same section 9.1 commands in Ubuntu under WSL, with the phone attached by `usbipd` (INSTALL.md
  section 1, "Using Windows (WSL)"). 8.2 was flashed this way on 2026-12-01.

## Release notes

Each release says what changed since the last one, what was tested on a phone (model and kernel build) and what
wasn't, which install steps changed, and the Unix account name the image was built with (`user` for 8.1 and 8.2;
you need it for the serial console login and for SSH). The same notes go in [CHANGELOG.md](../CHANGELOG.md).
