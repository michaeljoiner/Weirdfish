# rmtfs (shipped as rmtfs 1.2-1)

AUR recipe https://aur.archlinux.org/rmtfs.git at commit bc730f5b88a9 (2026-02-06), with its udev.rules and its three
historical patches (the 1.2 PKGBUILD no longer applies them), plus one change: `rmtfs-oplus-nvbk.patch` (same file as
rootfs/pkgs-patches/) applied in prepare(). It serves the OnePlus modem NV backup partitions; without them the modem's
watchdog fires 40 s after boot.

Upstream source: https://github.com/linux-msm/rmtfs tag v1.2 (BSD-3-Clause, tarball sha256 5be459af...).
The patch applies cleanly to it (checked 2026-11-21) and the shipped binary contains the patched partition names.
The phone build edited the AUR PKGBUILD by hand, so this file's sha256 is not the one in the shipped .BUILDINFO
(44051ecf...); the source and patch are the same.
