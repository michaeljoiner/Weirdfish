#!/bin/bash
# SPDX-License-Identifier: MIT
# stage-firmware.sh OWNER_DIR STAGE_DIR
# Builds the firmware trees a release image is made from, by tools/firmware/manifest.tsv only:
#   oem and soc rows from OWNER_DIR (made by extract-firmware.sh from the new owner's own phone),
#   redist rows (linux-firmware, wireless-regdb) and port rows (built here) from the port tree.
# STAGE_DIR then holds initramfs/firmware, rootfs/firmware, rootfs/firmware-modem and rootfs/qcom-share, the same
# layout as the port, so rootfs/build-rootfs.sh (RELEASE=1) and the kernel's initramfs step read it instead of the
# development phone's files. A file that is not in the manifest is not staged. Every hash is checked; an oem file that
# differs is refused unless OWNER_DIR/EXTRACTED.txt records --accept-other-build.
# OWNER_DIR "none" makes a firmware-free stage: only the redist and port rows (the published image, #322). The phone
# then installs the oem files itself (tools/firmware/install-firmware, ovaltine-firmware.service).
set -euo pipefail
PORT=$(cd "$(dirname "$0")/../.." && pwd)
M=$PORT/tools/firmware/manifest.tsv
OWN=${1:?usage: stage-firmware.sh OWNER_DIR STAGE_DIR}; STAGE=${2:?usage: stage-firmware.sh OWNER_DIR STAGE_DIR}
accept=0
if [ "$OWN" = none ]; then echo "stage-firmware: firmware-free stage (redist and port rows only)"
else
  [ -f "$OWN/EXTRACTED.txt" ] || { echo "stage-firmware: $OWN has no EXTRACTED.txt: run tools/firmware/fetch-firmware (or extract-firmware.sh) first"; exit 1; }
  head -1 "$OWN/EXTRACTED.txt" | grep -q 'accept-other-build=1' && accept=1
fi
sha() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
rm -rf "$STAGE"; mkdir -p "$STAGE"
n=0 bad=0
while IFS=$'\t' read -r path hash cls src; do
  case $cls in oem|soc) [ "$OWN" = none ] && continue; from=$OWN/$path ;; redist|port) from=$PORT/$path ;; *) continue ;; esac
  if [ ! -f "$from" ]; then echo "stage-firmware: missing $path ($cls)"; bad=$((bad + 1)); continue; fi
  if [ "$(sha "$from")" != "$hash" ]; then
    case $cls in
      soc) echo "stage-firmware: note: $path differs (SoC id value of this phone)" ;;
      oem) if [ $accept = 1 ]; then echo "stage-firmware: note: $path differs (other OxygenOS build, accepted)"
           else echo "stage-firmware: $path differs from the manifest"; bad=$((bad + 1)); continue; fi ;;
      *) echo "stage-firmware: $path in the port differs from the manifest"; bad=$((bad + 1)); continue ;;
    esac
  fi
  mkdir -p "$STAGE/$(dirname "$path")"; cp -p "$from" "$STAGE/$path"; n=$((n + 1))
done < <(grep -v '^#' "$M")
for d in initramfs/firmware rootfs/firmware rootfs/firmware-modem rootfs/qcom-share; do
  mkdir -p "$STAGE/$d"
  # symlinks of the port trees (ath11k hw2.1 -> hw2.0 and the like) carry no firmware: same links in the stage
  [ -d "$PORT/$d" ] || continue
  (cd "$PORT" && find "$d" -type l 2>/dev/null) | while IFS= read -r l; do
    mkdir -p "$STAGE/$(dirname "$l")"; ln -sfn "$(readlink "$PORT/$l")" "$STAGE/$l"
  done
done
# Ensure ath11k WCN6855 hw2.1 -> hw2.0 symlink exists even when staged from a public tree export (which skips dir symlinks).
if [ -d "$STAGE/initramfs/firmware/ath11k/WCN6855/hw2.0" ] && [ ! -e "$STAGE/initramfs/firmware/ath11k/WCN6855/hw2.1" ]; then
  ln -sfn hw2.0 "$STAGE/initramfs/firmware/ath11k/WCN6855/hw2.1"
fi
echo "stage-firmware: $n files staged in $STAGE, $bad problems"
[ $bad = 0 ] || exit 1
echo "STAGE_FIRMWARE_OK $STAGE"
