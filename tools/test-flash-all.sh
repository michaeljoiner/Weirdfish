#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Tests for tools/flash-all (board #44): --release DIR with a small fake release (split zstd root image, boot images,
# SHA256SUMS) and a fake fastboot that logs every call. No real device is touched.   bash tools/test-flash-all.sh
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok() { pass=$((pass+1)); }
no() { fail=$((fail+1)); echo "FAIL: $*"; }
command -v zstd >/dev/null || { echo "test-flash-all: needs zstd"; exit 1; }

# A copy of the script in a fake port, so its lib and tmp/ are the test's.
P=$T/port; mkdir -p "$P/tools" "$P/tmp" "$T/bin"
cp "$HERE/tools/flash-all" "$HERE/tools/lib-phone-serial.sh" "$P/tools/"
cat > "$T/bin/fastboot" <<'EOF'
#!/bin/sh
echo "fastboot $*" >> "$FAKE_LOG"
[ "$1" = -s ] && shift 2
case $1 in
  devices) [ -f "$FAKE_LOG.nophone" ] || printf 'ABCD1234\tfastboot\n'; exit 0 ;;
  getvar) case $2 in product) echo "product: taro" >&2 ;; serialno) echo "serialno: ABCD1234" >&2 ;; esac
          echo "Finished. Total time: 0.001s" >&2; exit 0 ;;
esac
case "$*" in *"$FAKE_FAILON"*) [ -n "$FAKE_FAILON" ] && { echo "FAILED (remote: 'injected')" >&2; exit 1; } ;; esac
echo "OKAY [  0.010s]" >&2
EOF
# adb too: with no phone in fastboot the serial lookup asks adb, and a real adb in WSL can hang (#7, port 5037)
cat > "$T/bin/adb" <<'EOF'
#!/bin/sh
echo "adb $*" >> "$FAKE_LOG"
[ "$1" = devices ] && echo "List of devices attached"
exit 0
EOF
chmod +x "$T/bin/fastboot" "$T/bin/adb"
export PATH="$T/bin:$PATH" FAKE_LOG=$T/log FAKE_FAILON=
unset OVALTINE_SERIAL SER RELEASE ROOTFS

# A fake release 9.9: a 3 MB root image, split in parts like 8.2.
mkrel() { # dir
  local d=$1; mkdir -p "$d"
  head -c 3000000 /dev/urandom > "$T/root.img"
  zstd -q -f "$T/root.img" -o "$T/root.zst"
  (cd "$d" && split -b 1000000 -d -a 2 "$T/root.zst" weirdfish-9.9-root.img.zst.part)
  echo boot > "$d/weirdfish-9.9-boot.img"; echo vboot > "$d/weirdfish-9.9-vendor_boot.img"
  (cd "$d" && sha256sum weirdfish-9.9-root.img.zst.part* weirdfish-9.9-boot.img weirdfish-9.9-vendor_boot.img > SHA256SUMS
   cp "$T/root.zst" weirdfish-9.9-root.img.zst; cp "$T/root.img" ovaltine-root.img
   sha256sum weirdfish-9.9-root.img.zst ovaltine-root.img >> SHA256SUMS; rm weirdfish-9.9-root.img.zst ovaltine-root.img)
}
run() { : > "$T/log"; out=$(timeout 60 bash "$P/tools/flash-all" "$@" 2>&1); rc=$?; }

# 1. --check: joins, unpacks, checks; no fastboot at all.
R=$T/rel1; mkrel "$R"
run --release "$R" --check
[ $rc = 0 ] && echo "$out" | grep -q FLASH_ALL_CHECKED && [ ! -s "$T/log" ] && cmp -s "$R/ovaltine-root.img" "$T/root.img" \
  && ok || no "--check: rc $rc, $out"

# 2. A full flash: the release's own files, in order, slot b, reboot.
run --release "$R"
exp="flash userdata $R/ovaltine-root.img|flash boot_a $R/weirdfish-9.9-boot.img|flash vendor_boot_a $R/weirdfish-9.9-vendor_boot.img|flash boot_b $R/weirdfish-9.9-boot.img|flash vendor_boot_b $R/weirdfish-9.9-vendor_boot.img|--set-active=b|reboot"
got=$(grep -E 'flash|set-active|reboot' "$T/log" | sed 's/^fastboot -s ABCD1234 //' | paste -sd'|' -)
[ $rc = 0 ] && echo "$out" | grep -q FLASH_ALL_DONE && [ "$got" = "$exp" ] && ok || no "flash: rc $rc, got $got, $out"

# 3. A corrupt part: refused before any fastboot call.
R=$T/rel3; mkrel "$R"; printf 'x' >> "$R/weirdfish-9.9-root.img.zst.part01"
run --release "$R"
[ $rc = 1 ] && [ ! -s "$T/log" ] && [ ! -f "$R/ovaltine-root.img" ] && ok || no "corrupt part: rc $rc, $out"

# 4. A wrong vendor_boot: refused.
R=$T/rel4; mkrel "$R"; echo dev > "$R/weirdfish-9.9-vendor_boot.img"
run --release "$R" --check
[ $rc = 1 ] && echo "$out" | grep -q 'mismatch\|match SHA256SUMS' && ok || no "bad vendor_boot: rc $rc, $out"

# 5. A vendor_boot SHA256SUMS doesn't list: refused (it must be the release's own).
R=$T/rel5; mkrel "$R"; sed -i '/vendor_boot/d' "$R/SHA256SUMS"
run --release "$R" --check
[ $rc = 1 ] && echo "$out" | grep -q 'no line for weirdfish-9.9-vendor_boot.img' && ok || no "unlisted vendor_boot: rc $rc, $out"

# 6. An unpacked image that doesn't match: refused, with the hint to unpack again.
R=$T/rel6; mkrel "$R"; echo junk > "$R/ovaltine-root.img"
run --release "$R" --check
[ $rc = 1 ] && echo "$out" | grep -q 'unpack it afresh' && ok || no "bad unpacked image: rc $rc, $out"

# 7. A failed write stops before set-active and reboot.
R=$T/rel1; FAKE_FAILON="flash boot_a" run --release "$R"
[ $rc = 1 ] && ! grep -q 'set-active\|reboot' "$T/log" && echo "$out" | grep -q 'failed' && ok || no "failed write: rc $rc, $out"

# 8. No phone in fastboot: exit 2 after the checks, nothing flashed.
touch "$T/log.nophone"; run --release "$R"; rm -f "$T/log.nophone"
[ $rc = 2 ] && ! grep -q 'flash' "$T/log" && ok || no "no phone: rc $rc, $out"

# 9. No SHA256SUMS, no folder, bad options.
mkdir -p "$T/empty"; run --release "$T/empty" --check; [ $rc = 1 ] && ok || no "no sums: rc $rc"
run --check; [ $rc = 2 ] && ok || no "--check alone: rc $rc"
run --release; [ $rc = 2 ] && ok || no "--release without a folder: rc $rc"

# 10. Two versions in one folder: refused rather than guessed.
R=$T/rel10; mkrel "$R"; echo x > "$R/weirdfish-1.0-boot.img"
run --release "$R" --check
[ $rc = 1 ] && echo "$out" | grep -q 'expected one' && ok || no "two versions: rc $rc, $out"

# 11. The built-image path (RELEASE=1) with sums from shasum-less Linux still works.
mkdir -p "$P/rootfs/out-release" "$P/out"
cp "$T/root.img" "$P/rootfs/out-release/ovaltine-root.img"
(cd "$P/rootfs/out-release" && sha256sum ovaltine-root.img > SHA256SUMS)
echo b > "$P/out/boot.img"; echo v > "$P/out/vendor_boot.img"; echo r > "$P/out/vendor_boot-release.img"
(cd "$P/out" && sha256sum boot.img vendor_boot.img > SHA256SUMS && sha256sum vendor_boot-release.img > SHA256SUMS.release)
: > "$T/log"; out=$(RELEASE=1 bash "$P/tools/flash-all" 2>&1); rc=$?
[ $rc = 0 ] && grep -q "vendor_boot_b $P/out/vendor_boot-release.img" "$T/log" && ok || no "RELEASE=1: rc $rc, $out"
# and without out/SHA256SUMS it points to --release
rm "$P/out/SHA256SUMS"; : > "$T/log"; out=$(RELEASE=1 bash "$P/tools/flash-all" 2>&1); rc=$?
[ $rc = 1 ] && echo "$out" | grep -q 'flash-all --release' && [ ! -s "$T/log" ] && ok || no "RELEASE=1 hint: rc $rc, $out"
# a boot image listed in out/SHA256SUMS but missing: refused before userdata is written (review of #44)
(cd "$P/out" && sha256sum boot.img vendor_boot.img > SHA256SUMS); rm "$P/out/boot.img"
: > "$T/log"; out=$(RELEASE=1 bash "$P/tools/flash-all" 2>&1); rc=$?
[ $rc = 1 ] && ! grep -q flash "$T/log" && ok || no "RELEASE=1 missing boot.img: rc $rc, $out, $(cat "$T/log")"

# 12. An option where the folder should be: the usage, not "no SHA256SUMS in --check".
run --release --check "$T/rel1"
[ $rc = 2 ] && echo "$out" | grep -q 'needs the release folder' && ok || no "--release --check DIR: rc $rc, $out"

echo "flash-all: $pass passed, $fail failed"
[ $fail = 0 ]
