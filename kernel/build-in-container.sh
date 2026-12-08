#!/bin/bash
# SPDX-License-Identifier: MIT
# Runs inside the ovaltine-build container (see ../build.sh).
#   /build/linux  kernel tree on the VM's ext4 volume (case-sensitive)
#   /build/out    kernel build directory
#   /port         this repository's port/ directory, from the Mac
# Produces /port/out/{boot,vendor_boot}.img for slot B.
set -euo pipefail

PORT=/port
K=/build/linux
O=/build/out
OUT=$PORT/out
DTB_NAME=sm8475-oneplus-ovaltine
# Experiment: pack another in-tree board DTB instead of ours.
BOOT_DTB=$( (grep -v "^#" "$PORT/kernel/dtb.override" 2>/dev/null || true) | head -1)
BOOT_DTB=${BOOT_DTB:-$DTB_NAME}
CMDLINE_FILE=$PORT/kernel/cmdline
mkdir -p "$O" "$OUT"
if [ ! -d "$K/.git" ]; then
  echo "build-in-container: $K is not a git checkout of torvalds/linux (see docs/INSTALL.md section 8.1)" >&2
  exit 2
fi
cd "$K"
# Start every build from the clean base commit, then apply the whole series in order.
# Applying onto a tree that kept older patches failed once a later patch changed the
# context of an earlier one (0010 next to 0009). Only the files the patches touch rebuild.
git checkout -q -- .
git clean -fdq   # files the patches create (the panel driver); the build dir is $O, outside the tree

# 1. Our device tree and patches on top of the base tree.
cp "$PORT"/kernel/dts/*.dts "$PORT"/kernel/dts/*.dtsi arch/arm64/boot/dts/qcom/
grep -q "$DTB_NAME.dtb" arch/arm64/boot/dts/qcom/Makefile ||
  echo "dtb-\$(CONFIG_ARCH_QCOM) += $DTB_NAME.dtb" >> arch/arm64/boot/dts/qcom/Makefile
# Bring-up aids, always built in (see kernel/src/).
cp "$PORT"/kernel/src/ovaltine-hold.c drivers/misc/
grep -q "ovaltine-hold.o" drivers/misc/Makefile || echo "obj-y += ovaltine-hold.o" >> drivers/misc/Makefile
# #119 probe B: how much of RAM survives a reset (inert without reserve_mem=...:crumbs on the command line).
cp "$PORT"/kernel/src/ovaltine-ramprobe.c drivers/misc/
grep -q "ovaltine-ramprobe.o" drivers/misc/Makefile || echo "obj-y += ovaltine-ramprobe.o" >> drivers/misc/Makefile
# PM8350B HV haptics (HAP520), driver v2 (FF_RUMBLE + FIFO effects). Built in since #159:
# no module unload path at all (rmmod teardown races caused resets on 2026-10-30).
cp "$PORT"/kernel/src/qcom-hv-haptics-mini.c drivers/input/misc/
grep -q "qcom-hv-haptics-mini.o" drivers/input/misc/Makefile || echo "obj-y += qcom-hv-haptics-mini.o" >> drivers/input/misc/Makefile
# OnePlus sensor devinfo for the sensor DSP (light, proximity, CCT need it),
# built in so SMEM item 130 exists before the SLPI starts.
cp "$PORT"/kernel/src/oplus_sensor_devinfo.c drivers/misc/
grep -q "oplus_sensor_devinfo.o" drivers/misc/Makefile || echo "obj-y += oplus_sensor_devinfo.o" >> drivers/misc/Makefile
if compgen -G "$PORT/kernel/patches/*.patch" >/dev/null; then
  for p in "$PORT"/kernel/patches/*.patch; do
    if git apply --check "$p" 2>/dev/null; then
      git apply "$p" && echo "applied $(basename "$p")"
    elif git apply --reverse --check "$p" 2>/dev/null; then
      : # already applied
    else
      echo "PATCH FAILED: $(basename "$p")"; exit 1
    fi
  done
fi

# 2. Config: defconfig + SoC fragment + ours, regenerated when a fragment changes.
FRAGS="arch/arm64/configs/sm8450.config $PORT/kernel/ovaltine.config"
stamp=$(cat arch/arm64/configs/defconfig $FRAGS | sha256sum | cut -c1-16)
if [ "$(cat "$O/.frag-stamp" 2>/dev/null)" != "$stamp" ]; then
  make -s O="$O" defconfig
  scripts/kconfig/merge_config.sh -m -O "$O" "$O/.config" $FRAGS >/dev/null
  make -s O="$O" olddefconfig
  echo "$stamp" > "$O/.frag-stamp"
  # Report fragment lines that did not survive olddefconfig.
  grep -hE '^CONFIG_' "$PORT/kernel/ovaltine.config" | while read -r l; do
    grep -qxF "$l" "$O/.config" || echo "CONFIG NOT SET AS ASKED: $l"
  done
fi

# 3. Kernel and our DTB. Everything the initramfs needs is built in; the
# modules go to the Arch root separately (tools/push-modules).
make -s O="$O" -j"$(nproc)" Image modules "qcom/$DTB_NAME.dtb" "qcom/$BOOT_DTB.dtb"
KREL=$(make -s O="$O" kernelrelease)
MODS=$(mktemp -d)
make -s O="$O" INSTALL_MOD_PATH="$MODS" INSTALL_MOD_STRIP=1 DEPMOD=true modules_install
rm -f "$MODS/lib/modules/$KREL/build" "$MODS/lib/modules/$KREL/source"
tar -C "$MODS/lib/modules" -czf "$OUT/modules.tar.gz" "$KREL"
echo "$KREL" > "$OUT/modules.release"
rm -rf "$MODS"
IMAGE=$O/arch/arm64/boot/Image
DTB=$O/arch/arm64/boot/dts/qcom/$BOOT_DTB.dtb
# ABL edits the DTB in place with little slack; give it 64 KiB.
dtc -q -I dtb -O dtb -p 65536 -o /tmp/padded.dtb "$DTB" && DTB=/tmp/padded.dtb
echo "boot dtb: $BOOT_DTB"

# 4. Initramfs: static busybox and our init.
IRD=$(mktemp -d)
mkdir -p "$IRD"/{bin,sbin,dev,proc,sys,tmp,run,config,mnt}
cp /bin/busybox "$IRD/bin/busybox"
file "$IRD/bin/busybox" | grep -q 'statically linked' || { echo "busybox is not static"; exit 1; }
install -m 0755 "$PORT/initramfs/init" "$IRD/init"
gcc -static -O2 -o "$IRD/bin/reboot2" "$PORT/initramfs/src/reboot2.c"
gcc -static -O2 -o "$IRD/bin/btrfs-snap" "$PORT/initramfs/src/btrfs-snap.c"
gcc -static -O2 -o "$IRD/bin/keyheld" "$PORT/initramfs/src/keyheld.c"
gcc -static -O2 -o "$IRD/bin/splash" "$PORT/initramfs/src/splash.c" -lm
# Overlay files (scripts, /etc) copied over the initramfs root.
[ -d "$PORT/initramfs/overlay" ] && cp -a "$PORT"/initramfs/overlay/. "$IRD/"
# Extra static tools (iw, ...) for bring-up.
[ -d "$PORT/initramfs/bin-extra" ] && cp -a "$PORT"/initramfs/bin-extra/* "$IRD/bin/"
# Firmware the built-in drivers request at probe (cpio keeps symlinks). Release boot images: INITRAMFS_FIRMWARE is
# the stage's initramfs/firmware (tools/firmware/stage-firmware.sh: the new owner's own extraction plus the
# redistributable files), so none of the development phone's firmware goes in (issue #846).
FWSRC=${INITRAMFS_FIRMWARE:-$PORT/initramfs/firmware}
if [ -n "${INITRAMFS_FIRMWARE:-}" ] && [ ! -d "$FWSRC" ]; then
  echo "build-in-container: INITRAMFS_FIRMWARE does not exist: $FWSRC" >&2
  exit 2
fi
[ -d "$FWSRC" ] && mkdir -p "$IRD/lib" && cp -a "$FWSRC" "$IRD/lib/firmware"
(cd "$IRD" && find . | cpio -o -H newc --owner=0:0 --quiet | gzip -9) > "$OUT/initramfs.cpio.gz"
rm -rf "$IRD"

# 5. Boot images, header v4 as on stock (unpack_bootimg of A.09).
# LAYOUT=negroni (kernel/layout file): the OnePlus 10 Pro mainline recipe,
# gzip kernel + ramdisk in boot.img, vendor_boot carries only the DTB.
LAYOUT=$( (grep -v "^#" "$PORT/kernel/layout" 2>/dev/null || true) | head -1)
LAYOUT=${LAYOUT:-split}
echo "layout: $LAYOUT"
CMDLINE=$(grep -v '^#' "$CMDLINE_FILE" | tr '\n' ' ' | sed 's/  */ /g; s/ $//')
# Per-experiment additions (e.g. ovaltine.smoke=1), if present.
[ -f "$PORT/kernel/cmdline.extra" ] && CMDLINE="$CMDLINE $(grep -v '^#' "$PORT/kernel/cmdline.extra" | tr '\n' ' ' | sed 's/ *$//')"
echo "cmdline: $CMDLINE"
COMMON="--header_version 4 --pagesize 4096 --os_version 12.0.0 --os_patch_level 2022-08 --base 0 --kernel_offset 0x8000 --ramdisk_offset 0x1000000 --tags_offset 0x100 --dtb_offset 0x1f00000"
if [ "$LAYOUT" = negroni ]; then
  gzip -9 -n -c "$IMAGE" > "$OUT/Image.gz"
  mkbootimg $COMMON --kernel "$OUT/Image.gz" --ramdisk "$OUT/initramfs.cpio.gz" \
    --out "$OUT/boot.img"
  mkbootimg $COMMON --dtb "$DTB" --vendor_cmdline "$CMDLINE" \
    --vendor_boot "$OUT/vendor_boot.img"
  # Release images: the same with ovaltine.release=1 (initramfs: no USB root shells, no rescue shell) and
  # hung_task_panic=0 (#154: a task stuck 120 s, a pulled USB stick or a long btrfs operation, must not reboot a user's phone)
  mkbootimg $COMMON --dtb "$DTB" --vendor_cmdline "$CMDLINE ovaltine.release=1 hung_task_panic=0" \
    --vendor_boot "$OUT/vendor_boot-release.img"
else
  mkbootimg $COMMON --kernel "$IMAGE" \
    --dtb "$DTB" --vendor_ramdisk "$OUT/initramfs.cpio.gz" \
    --vendor_cmdline "$CMDLINE" \
    --out "$OUT/boot.img" --vendor_boot "$OUT/vendor_boot.img"
fi

cp "$DTB" "$OUT/$BOOT_DTB.dtb"

# 6. A minimal dtbo (one empty overlay with our ids), for ABLs that want one.
dtc -q -@ -I dts -O dtb -o /tmp/ovl.dtbo "$PORT/kernel/dtbo/ovaltine-dummy-overlay.dts"
mkdtboimg create "$OUT/dtbo.img" --page_size=4096 /tmp/ovl.dtbo
cp "$O/.config" "$OUT/config"
( cd "$OUT" && sha256sum boot.img vendor_boot.img dtbo.img "$BOOT_DTB.dtb" modules.tar.gz > SHA256SUMS
  [ -f vendor_boot-release.img ] && sha256sum vendor_boot-release.img > SHA256SUMS.release || rm -f SHA256SUMS.release )
echo "BUILD_OK $KREL $(du -h "$OUT/boot.img" | cut -f1) $(du -h "$OUT/vendor_boot.img" | cut -f1) modules $(du -h "$OUT/modules.tar.gz" | cut -f1)"
