#!/bin/bash
# SPDX-License-Identifier: MIT
# extract-firmware.sh --ssh | --adb  [--slot a|b] [--out DIR] [--accept-other-build]
#
# Copies the proprietary firmware this port needs (DSPs, modem, GPU zap shader and sqe, iris video, sensor and audio
# configs: the "oem" rows of tools/firmware/manifest.tsv) from YOUR OWN phone's stock partitions into DIR
# (default port/firmware-owner), checks every file's sha256 against the manifest, and reads the SoC id files.
# The port never ships these files; a release image is built from DIR (tools/firmware/stage-firmware.sh).
#
#   --adb   the phone runs stock OxygenOS with root over adb (the Magisk boot from RAM of docs/INSTALL.md section 5,
#           nothing flashed). Files come from the mounted stock partitions (/vendor/firmware_mnt, /vendor/dsp,
#           /vendor/bt_firmware, /vendor, /odm). Do this before installing: the install keeps those partitions,
#           but the image you flash needs the files.
#   --ssh   the phone already runs this port (tools/phone-ssh): tools/firmware/fw-helper.sh reads the same
#           partitions read-only (modem, dsp, bluetooth mounted ro; vendor and odm out of super, read-only).
# Only firmware partitions are read. persist, modemst, fsg and the other per-phone partitions are never touched.
# The manifest was made from OxygenOS 12 A.09 (CPH2417, the build docs/INSTALL.md requires). On another build the
# hashes differ: the run fails unless --accept-other-build, which keeps the files and records every mismatch.
set -euo pipefail
PORT=$(cd "$(dirname "$0")/../.." && pwd)
M=$PORT/tools/firmware/manifest.tsv
MODE="" SLOT=a OUT=$PORT/firmware-owner ACCEPT=0
while [ $# -gt 0 ]; do
  case $1 in
    --ssh|--adb) MODE=${1#--}; shift ;;
    --slot) SLOT=$2; shift 2 ;;
    --out) OUT=$2; shift 2 ;;
    --accept-other-build) ACCEPT=1; shift ;;
    *) sed -n 2,20p "$0"; exit 2 ;;
  esac
done
[ -n "$MODE" ] || { sed -n 2,20p "$0"; exit 2; }
case $SLOT in a|b) ;; *) echo "slot must be a or b"; exit 2 ;; esac
# Which 10T (#226, docs/MODEM.md "Other 10T models"). The stock bootloader names the hardware project (21842 for
# CPH2413, CPH2415 and CPH2417; 21841 for the Chinese PGP110) and Android names the model. CPH2413 and CPH2415 run
# the same Qualcomm firmware release as CPH2417 and only need --accept-other-build. PGP110 is a different hardware
# project nobody has looked at: refused unless --accept-other-build.
case $MODE in
  adb) model=$(adb shell getprop ro.product.model 2>/dev/null | tr -d '\r'); prj=$(adb shell getprop ro.boot.prjname 2>/dev/null | tr -d '\r') ;;
  ssh) model=""; prj=$("$PORT/tools/phone-ssh" "sed -n 's/^androidboot.prjname = \"\\(.*\\)\"/\\1/p' /proc/bootconfig" 2>/dev/null) ;;
esac
echo "extract-firmware: model ${model:-unknown}, project ${prj:-unknown}"
case "$model/$prj" in
  CPH2417/*|/21842) ;;
  CPH2413/*|CPH2415/*) echo "extract-firmware: $model: the modem files are the same Qualcomm release as the CPH2417, but hashes will differ; expect to need --accept-other-build" ;;
  *)
    echo "extract-firmware: ${model:-this phone} (project ${prj:-unknown}) is not a model this port has firmware notes for (PGP110 is project 21841)."
    [ $ACCEPT = 1 ] || { echo "extract-firmware: stopping; rerun with --accept-other-build to extract anyway"; exit 1; } ;;
esac
sha() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
LIST=$TMP/list; awk -F'\t' '!/^#/ && $3=="oem" {print $4}' "$M" | sort -u > "$LIST"
echo "extract-firmware: $(wc -l < "$LIST" | tr -d ' ') files over $MODE, slot $SLOT"
mkdir -p "$TMP/x"
case $MODE in
  ssh)
    "$PORT/tools/phone-ssh" 'cat > /var/tmp/fw-helper.sh' < "$PORT/tools/firmware/fw-helper.sh"
    "$PORT/tools/phone-ssh" "sh /var/tmp/fw-helper.sh $SLOT; rm -f /var/tmp/fw-helper.sh" < "$LIST" | tar -x -C "$TMP/x" ;;
  adb)
    command -v adb >/dev/null || { echo "adb not found"; exit 1; }
    adb shell su -c id 2>/dev/null | grep -q 'uid=0' || { echo "no root over adb: boot the Magisk image from RAM and allow Shell (docs/INSTALL.md section 5)"; exit 1; }
    # part:path -> path under / on Android
    awk -F: '{r=$1; sub(/^[^:]*:/, ""); m["modem"]="vendor/firmware_mnt/"; m["dsp"]="vendor/dsp/"; m["bluetooth"]="vendor/bt_firmware/";
              m["vendor"]="vendor/"; m["odm"]="odm/"; print m[r] $0}' "$LIST" > "$TMP/alist"
    adb push "$TMP/alist" /data/local/tmp/fwlist >/dev/null
    adb exec-out su -c 'tar -cf - -C / -T /data/local/tmp/fwlist 2>/dev/null' | tar -x -C "$TMP/x/" || true
    adb shell rm -f /data/local/tmp/fwlist
    # back to the part/path layout fw-helper.sh writes
    while IFS= read -r line; do
      part=${line%%:*}; rel=${line#*:}
      case $part in modem) a=vendor/firmware_mnt/$rel;; dsp) a=vendor/dsp/$rel;; bluetooth) a=vendor/bt_firmware/$rel;; vendor) a=vendor/$rel;; odm) a=odm/$rel;; esac
      # vendor and odm already sit at their part/path layout: copying them onto themselves fails and set -e stops
      [ "$a" = "$part/$rel" ] && continue
      [ -f "$TMP/x/$a" ] && mkdir -p "$TMP/x/$part/$(dirname "$rel")" && cp "$TMP/x/$a" "$TMP/x/$part/$rel"
    done < "$LIST"
    mkdir -p "$TMP/x/soc"
    for f in family machine soc_id revision hw_platform platform_subtype platform_subtype_id platform_version; do
      adb exec-out cat "/sys/devices/soc0/$f" > "$TMP/x/soc/$f" 2>/dev/null || true
    done ;;
esac
# place every manifest file under OUT at its port path, check its hash
mkdir -p "$OUT"; chmod 700 "$OUT"
ok=0 miss=0 diff=0 sdiff=0; REP=$OUT/EXTRACTED.txt
{ echo "# extract-firmware $(date '+%F %T %Z') mode=$MODE slot=$SLOT accept-other-build=$ACCEPT"; } > "$REP"
while IFS=$'\t' read -r path hash cls src; do
  case $cls in
    oem) part=${src%%:*}; f=$TMP/x/$part/${src#*:} ;;
    soc) f=$TMP/x/soc/${src##*/} ;;
    *) continue ;;
  esac
  if [ ! -f "$f" ]; then miss=$((miss + 1)); echo "MISSING $path ($src)" >> "$REP"; continue; fi
  h=$(sha "$f")
  if [ "$h" != "$hash" ]; then
    echo "DIFFERS $path ($src) $h" >> "$REP"
    # SoC id files are values read from this phone: a different revision is noted, not fatal
    if [ "$cls" = soc ]; then sdiff=$((sdiff + 1)); else diff=$((diff + 1)); [ $ACCEPT = 1 ] || continue; fi
  fi
  mkdir -p "$OUT/$(dirname "$path")"; cp "$f" "$OUT/$path"; ok=$((ok + 1))
done < <(grep -v '^#' "$M")
echo "placed $ok, missing $miss, differing $diff (soc id values differing: $sdiff)" | tee -a "$REP"
echo "report: $REP"
[ $miss = 0 ] && { [ $diff = 0 ] || [ $ACCEPT = 1 ]; } || { echo "extract-firmware: incomplete (see the report)"; exit 1; }
echo "EXTRACT_FIRMWARE_OK $OUT"
