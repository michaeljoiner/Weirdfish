#!/bin/bash
# SPDX-License-Identifier: MIT
# Build the libcamera packages on the Mac in an arm64 Arch Linux ARM container, without touching the phone.
# Uses the ovaltine-rootfs docker volume (the phone's Arch rootfs, /target) as the read-only lower layer of an
# overlayfs, so makedepends are installed into a scratch layer (docker volume camb-work) and the rootfs volume is not
# changed. Heavy job: run it as
#   tools/mac-heavy run NAME -- bash packages/libcamera/build-in-arch-container.sh [test]
# makepkg runs with -C: a reused source tree gets the patches applied twice and the build breaks.
# Needs a running docker (colima start). Packages land in out/libcamera-<pkgver>-<pkgrel>/ (set OUTDIR below).
# "test" also builds with -D test=true in a second build dir and runs `meson test` (no phone devices: 43 pass, 34 skip
# for lack of vimc/media devices; process, unixsocket_ipc and log_process fail on `fork: Operation not permitted` in
# the container, v4l2_compat needs python `packaging`; none of that is our code).
# AWB_STATS_TEST=1 also builds camera-isp/awb/tests/swstats_shade_test.cpp against the build tree and runs it (the
# statistics side of patch 0034: lens shading colour shift, bin centroids), and compiles the files 0034 touches with
# libcamera's warnings on (the package itself is built with werror=false). SKIP_BUILD=1 with it: only that, on the
# tree the last build left in camb-work.
# MAKEPKG_EXTRA: more makepkg options, e.g. --skipchecksums.
# ROOTFS_VOL=name: another volume than ovaltine-rootfs as the lower layer. A build host that has never built the
# phone's root filesystem can make a plain Arch Linux ARM base with packages/libcamera/make-base-volume.sh; packages
# built on it link against the current repository, so check their dependencies against the phone before installing.
# Clean up afterwards: docker volume rm camb-work; colima stop (if you started it).
set -e
PORT=$(cd "$(dirname "$0")/../.." && pwd)
OUTDIR=${OUTDIR:-out/libcamera-0.7.2-6}
mkdir -p "$PORT/$OUTDIR"
docker volume create camb-work >/dev/null
cat > "$PORT/tmp/camb-inner.sh" <<INNER
set -e
mkdir -p /work/up /work/w /m
mountpoint -q /m || mount -t overlay overlay -o lowerdir=/r/target,upperdir=/work/up,workdir=/work/w /m
mountpoint -q /m/proc || mount -t proc proc /m/proc
mountpoint -q /m/dev || mount --rbind /dev /m/dev
cp /etc/resolv.conf /m/etc/resolv.conf
mkdir -p /m/pkgsrc /m/pkgout; mount --bind /port/packages/libcamera /m/pkgsrc; mount --bind /port/$OUTDIR /m/pkgout
mkdir -p /m/awbtests; mount --bind /port/camera-isp/awb/tests /m/awbtests
chroot /m bash -eo pipefail -c '
pacman -Sy --noconfirm --needed base-devel git cmake meson ninja gtest libdrm libevent libjpeg-turbo libtiff libyaml libyuv libpisp python-jinja python-ply python-yaml sdl2 gst-plugins-base gnutls libunwind libglvnd 2>&1 | tail -5
id builder >/dev/null 2>&1 || useradd -m builder
if [ "${SKIP_BUILD:-}" != 1 ]; then
install -d -o builder /home/builder/lc
cd /home/builder/lc
cp /pkgsrc/PKGBUILD /pkgsrc/00*.patch .
chown -R builder .
su builder -c "cd /home/builder/lc && nice -n 10 makepkg -fC --nocheck --skippgpcheck --noconfirm ${MAKEPKG_EXTRA:-} 2>&1 | tail -60; exit \\\${PIPESTATUS[0]}"
cp /home/builder/lc/*.pkg.tar.* /pkgout/
fi
if [ "${AWB_STATS_TEST:-}" = 1 ]; then
  su builder -c "cd /home/builder/lc/src && g++ -std=c++20 -DLIBCAMERA_BASE_PRIVATE -O1 -Wall -I libcamera/include -I build/include -o /tmp/swstats_shade_test /awbtests/swstats_shade_test.cpp -L build/src/libcamera -L build/src/libcamera/base -lcamera -lcamera-base && LD_LIBRARY_PATH=build/src/libcamera:build/src/libcamera/base /tmp/swstats_shade_test"
  su builder -c "cd /home/builder/lc/src && for f in ipa/simple/algorithms/awb.cpp ipa/simple/algorithms/awb_core.cpp libcamera/software_isp/swstats_cpu.cpp; do g++ -std=c++20 -DLIBCAMERA_BASE_PRIVATE -fsyntax-only -Wall -Wextra -Wshadow -Wmissing-declarations -Wextra-semi -Wno-unused-parameter -include build/config.h -I libcamera/include -I build/include -I build/include/libcamera/ipa -I libcamera/src/ipa -I libcamera/src/ipa/simple -I libcamera/src/ipa/simple/algorithms -I libcamera/src/libcamera/software_isp -I libcamera/src libcamera/src/\\\$f && echo warnings-clean: \\\$f; done"
fi
if [ "${1:-}" = test ]; then
  su builder -c "cd /home/builder/lc/src/libcamera && meson setup build-test -D v4l2=enabled -D tracing=disabled -D test=true -D werror=false -D documentation=disabled -D pycamera=disabled -D qcam=disabled -D lc-compliance=disabled -D pipelines=simple,uvcvideo -D ipas=simple -D rpi-awb-nn=disabled --buildtype=plain && meson compile -C build-test -j 4 && meson test -C build-test --no-rebuild || true"
fi
' bash ${1:-}
INNER
docker run --rm --privileged -v "${ROOTFS_VOL:-ovaltine-rootfs}":/r:ro -v camb-work:/work -v "$PORT":/port ubuntu:24.04 bash /port/tmp/camb-inner.sh "${1:-}"
[ "${SKIP_BUILD:-}" = 1 ] || (cd "$PORT/$OUTDIR" && sha256sum *.pkg.tar.xz > SHA256SUMS)
