#!/system/bin/sh
# SPDX-License-Identifier: MIT
# Copy slot A firmware (stock OxygenOS 12 A.09) onto slot B, verifying each.
# Run as root on stock Android booted from slot A. Slot A is only read.
# Boot, vendor_boot, dtbo, recovery, vbmeta* and the dynamic partitions are
# left alone. Slot B's previous contents are in backup/2026-10-14-stock-a09.
[ "$(getprop ro.boot.slot_suffix)" = "_a" ] || { echo "not running from slot A"; exit 1; }
cd /dev/block/by-name || exit 1
bad=0
for p in abl aop aop_config bluetooth cpucp devcfg dsp engineering_cdt featenabler hyp imagefv keymaster modem oplusstanvbk qupfw shrm splash tz uefi uefisecapp xbl xbl_config xbl_ramdump; do
  a=$(readlink -f ${p}_a); b=$(readlink -f ${p}_b)
  sa=$(blockdev --getsize64 $a); sb=$(blockdev --getsize64 $b)
  [ "$sa" -le "$sb" ] || { echo "SKIP $p: slot A larger ($sa > $sb)"; bad=1; continue; }
  ha=$(head -c $sa $a | sha256sum | cut -d' ' -f1)
  hb0=$(head -c $sa $b | sha256sum | cut -d' ' -f1)
  if [ "$ha" = "$hb0" ]; then echo "SAME $p"; continue; fi
  dd if=$a of=$b bs=4096 count=$((sa / 4096)) conv=fsync 2>/dev/null
  hb=$(head -c $sa $b | sha256sum | cut -d' ' -f1)
  if [ "$ha" = "$hb" ]; then echo "OK   $p ($sa bytes)"; else echo "FAIL $p"; bad=1; fi
done
sync
[ $bad = 0 ] && echo SYNC_ALL_OK || echo SYNC_HAD_PROBLEMS
