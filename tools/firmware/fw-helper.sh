#!/bin/sh
# SPDX-License-Identifier: MIT
# fw-helper.sh SLOT  (root, on a phone running this port's Linux; called by tools/firmware/extract-firmware.sh --ssh)
# Reads "part:path" lines on stdin (part = modem, dsp, bluetooth, vendor or odm) and writes a tar of those files to
# stdout as part/path. Everything is read-only: modem, dsp and bluetooth (FAT, ext4) are mounted ro; vendor and odm
# (erofs inside super) are mapped with a read-only device-mapper table from lpdump's extents and read with dump.erofs.
# Nothing else is touched (no persist, modemst, fsg or other per-phone partitions). Cleans up on every exit.
set -u
S=${1:-a}
W=$(mktemp -d /run/fw-helper.XXXXXX) || exit 1
chmod 700 "$W"; mkdir -p "$W/mnt" "$W/out"
cleanup() {
  for p in modem dsp bluetooth; do mountpoint -q "$W/mnt/$p" 2>/dev/null && umount "$W/mnt/$p"; done
  for p in vendor odm; do dmsetup remove "fw-ro-$p-$$" 2>/dev/null; done
  rm -rf "$W"
}
trap cleanup EXIT INT TERM HUP
SUP=/dev/disk/by-partlabel/super
open_part() {   # $1 = part; echoes where to read it from (a directory, or "erofs:<device>")
  case $1 in
    modem|dsp|bluetooth)
      if ! mountpoint -q "$W/mnt/$1"; then
        mkdir -p "$W/mnt/$1"
        mount -o ro,noexec,nosuid,nodev "/dev/disk/by-partlabel/$1_$S" "$W/mnt/$1" || return 1
      fi
      echo "$W/mnt/$1" ;;
    vendor|odm)
      d=/dev/mapper/fw-ro-$1-$$
      if [ ! -e "$d" ]; then
        tbl=$(lpdump "$SUP" 2>/dev/null | awk -v n="$1_$S" -v sup="$SUP" \
          '$1=="Name:"{on=($2==n)} on && $2==".." && $4=="linear" {printf "%d %d linear %s %d\n", $1, $3-$1+1, sup, $6}')
        [ -n "$tbl" ] || { echo "fw-helper: $1_$S is not in super" >&2; return 1; }
        echo "$tbl" | dmsetup create --readonly "fw-ro-$1-$$" || return 1
      fi
      echo "erofs:$d" ;;
    *) echo "fw-helper: unknown partition $1" >&2; return 1 ;;
  esac
}
n=0; bad=0
while IFS= read -r line; do
  [ -n "$line" ] || continue
  part=${line%%:*}; rel=${line#*:}
  case $rel in /*|*..*) echo "fw-helper: refusing path $line" >&2; bad=$((bad + 1)); continue ;; esac
  src=$(open_part "$part") || { bad=$((bad + 1)); continue; }
  mkdir -p "$W/out/$part/$(dirname "$rel")"
  case $src in
    erofs:*) dump.erofs --cat --path="/$rel" "${src#erofs:}" > "$W/out/$part/$rel" 2>/dev/null \
               || { echo "fw-helper: missing $line" >&2; rm -f "$W/out/$part/$rel"; bad=$((bad + 1)); continue; } ;;
    *) cp "$src/$rel" "$W/out/$part/$rel" 2>/dev/null || { echo "fw-helper: missing $line" >&2; bad=$((bad + 1)); continue; } ;;
  esac
  n=$((n + 1))
done
for f in family machine soc_id revision hw_platform platform_subtype platform_subtype_id platform_version; do
  mkdir -p "$W/out/soc"; cat "/sys/devices/soc0/$f" > "$W/out/soc/$f" 2>/dev/null
done
echo "fw-helper: $n files read, $bad problems (slot $S)" >&2
tar -C "$W/out" -cf - .
