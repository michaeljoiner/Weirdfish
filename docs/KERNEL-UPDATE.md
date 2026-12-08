# Kernel updates on the phone

Status: DRAFT, refreshed 2026-11-21. What was tested on the phone: `--status`, `--check` (OK, nothing written), a bad
package (refused), and a call with `PHONE_SUDO=1` (refused), with a kernel #170 package on 2026-11-01. A real install,
`--rollback` and the automatic revert have NOT been run yet, on any kernel; the development phone gets its kernels
from the developer's own scripts, which also write slot B only.

Both release drafts are in the tree now. `kernel/drafts/release/0001` (no USB root shells and the automatic revert,
with `ovaltine.release=1`) is in `initramfs/init`, and every kernel build writes `out/vendor_boot-release.img` beside
the development one. `0002` is in `kernel/build-in-container.sh`: with `INITRAMFS_FIRMWARE=<stage>/initramfs/firmware`
the boot image takes its firmware from the owner's staged extraction (`tools/firmware/stage-firmware.sh`) and not
from the development phone's tree. A clean-machine build from the staged public tree with `INITRAMFS_FIRMWARE` was
verified on 2026-11-21 (see `docs/INSTALL.md` section 8 for the exact steps): 0 config diff and 0
module list diff against kernel #191, with identical `vendor_boot.img`, `vendor_boot-release.img`, `dtbo.img`, and
`sm8475-oneplus-ovaltine.dtb` sha256 hashes.

The active slot is read from the GPT attribute bits of `boot_a`/`boot_b` (bit 50 active, 54 successful, 55
unbootable), because this ABL passes no `androidboot.slot_suffix`. On the development phone: boot_b 48-53 (priority 3,
active, 7 tries), boot_a 49, 51-53; neither has the successful bit.

## Pieces

| Where | What |
|---|---|
| Mac: `port/tools/kernel-package [OUTDIR]` | Packs a built kernel (`out/` by default) as `ovaltine-kernel-<build>.tar`: `boot.img`, `vendor_boot.img`, `modules.tar.gz`, `KERNEL` (build number, kernel release, date), `SHA256SUMS` |
| Phone: `/usr/local/sbin/phone-kernel-update` (overlay) | `--check PKG` (verify, writes nothing), `PKG` (install), `--rollback`, `--status`. Root only, through the owner's sudo |
| Phone: `phone-boot-ok` (`boot-ok.sh`) | Clears `/var/lib/phone-kernel/pending` after a healthy boot: the update is proven |
| Release initramfs (`initramfs/init` with `ovaltine.release=1`, from `kernel/drafts/release/0001-...diff`; in `vendor_boot-release.img`; never run on a phone) | With an update pending and two failed boots, writes the saved kernel back to slot B, swaps the modules back and reboots |

## What an install does

1. Refuses unless the phone booted slot B, no other update is pending, and the package's checksums and module
   release match.
2. Saves the running kernel: the whole `boot_b` and `vendor_boot_b` partitions and `/usr/lib/modules/<release>`, to
   `/var/lib/phone-kernel/prev/`, and takes a snapper snapshot "Before kernel #N".
3. Puts the new modules in place (the old ones stay as `<release>.old`), runs `depmod`.
4. Writes `pending`, then the two images to slot B, reading each back to compare.
5. The owner reboots. A healthy boot clears `pending`.

Slot A is never written by this path. It keeps the kernel from the last full install (`flash-all`), so a phone whose
slot B kernel does not boot at all can still be started from a computer: `fastboot --set-active=a`, `fastboot reboot`.

## Limits

- No signature: the package is checked against its own SHA256SUMS only. Anyone who can run root on the phone can
  install a kernel anyway; a signature matters once packages are downloaded (add one before an online update).
- A kernel that panics before the initramfs runs cannot revert itself (the ABL keeps booting slot B; `panic=30`
  loops). Recovery needs a computer and fastboot, as above.
- All builds use the same kernel release string (`7.3.0-rc7-ovaltine+`), which is why the old modules are kept under
  `<release>.old` instead of side by side. A per-build `CONFIG_LOCALVERSION` would be cleaner.
- Agents cannot run it: it refuses when started through `phone-sudo` (which sets `PHONE_SUDO=1`); `phone-sudo` itself would not look inside a root-owned script.
