#!/bin/bash
# SPDX-License-Identifier: MIT
# A plain Arch Linux ARM base in a docker volume, for build-in-arch-container.sh on a build host that does not have
# the phone's root filesystem volume (ovaltine-rootfs, made by rootfs/build-rootfs.sh):
#
#   bash packages/libcamera/make-base-volume.sh [VOLUME]        (default alarm-base; about 2 GB, a few minutes)
#   ROOTFS_VOL=alarm-base OUTDIR=out/libcamera-<ver> tools/mac-heavy run NAME -- \
#     bash packages/libcamera/build-in-arch-container.sh
#
# The volume holds /target: the Arch Linux ARM aarch64 tarball, keyring set up, kernel and firmware packages removed,
# then fully upgraded. Packages built on it link against the repository as it is that day, not against what the phone
# has installed: compare their dependencies with the phone (pacman -Qp --info, then pacman -Q on the phone) before
# installing them, or build on the phone's volume instead.
# ALARM_TARBALL_URL overrides the download; ALARM_MIRROR=http://host builds from one mirror (see rootfs/build-rootfs.sh).
# Remove with: docker volume rm VOLUME
set -e
VOL=${1:-alarm-base}
URL=${ALARM_TARBALL_URL:-http://os.archlinuxarm.org/os/ArchLinuxARM-aarch64-latest.tar.gz}
docker volume create "$VOL" >/dev/null
docker run --rm --privileged -e URL="$URL" -e ALARM_MIRROR="${ALARM_MIRROR:-}" -v "$VOL":/r ubuntu:24.04 bash -ec '
T=/r/target
if [ -e /r/.base-ready ]; then echo "base volume is ready"; exit 0; fi
apt-get update -qq >/dev/null
apt-get install -y -qq curl libarchive-tools >/dev/null
rm -rf "$T"; mkdir -p "$T"
echo "fetching $URL"
curl -fsSL "$URL" | bsdtar -xpf - -C "$T" --numeric-owner
# pacman wants its root to be a mount point (free space check)
mount --bind "$T" "$T"
mount -t proc proc "$T/proc"
mount --rbind /dev "$T/dev"
rm -f "$T/etc/resolv.conf"; cp /etc/resolv.conf "$T/etc/resolv.conf"
if [ -n "$ALARM_MIRROR" ]; then
  printf "Server = %s/\$arch/\$repo\nServer = http://mirror.archlinuxarm.org/\$arch/\$repo\n" "${ALARM_MIRROR%/}" > "$T/etc/pacman.d/mirrorlist"
fi
chroot "$T" bash -ec "
pacman-key --init
pacman-key --populate archlinuxarm
pacman -Qq | grep -e ^linux-aarch64 -e ^linux-firmware | xargs -r pacman -Rdd --noconfirm >/dev/null || true
pacman -Syu --noconfirm 2>&1 | tail -4
pacman -Scc --noconfirm >/dev/null 2>&1 || true
"
umount -R "$T/dev" "$T/proc" 2>/dev/null || true
umount "$T" 2>/dev/null || true
touch /r/.base-ready
du -sh "$T" | sed "s/^/base: /"
'
