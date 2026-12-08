#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Tests for tools/back-to-android (board #44) with a fake fastboot that logs every call and fake images with the right
# headers. No real device is touched.   bash tools/test-back-to-android.sh
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok() { pass=$((pass+1)); }
no() { fail=$((fail+1)); echo "FAIL: $*"; }

P=$T/port; mkdir -p "$P/tools" "$P/tmp" "$T/bin"
cp "$HERE/tools/back-to-android" "$HERE/tools/lib-phone-serial.sh" "$P/tools/"
cat > "$T/bin/fastboot" <<'EOF'
#!/bin/sh
echo "fastboot $*" >> "$FAKE_LOG"
[ "$1" = -s ] && shift 2
case $1 in
  devices) [ -f "$FAKE_LOG.nophone" ] || printf 'ABCD1234\tfastboot\n'; exit 0 ;;
  getvar) case $2 in product) echo "product: ${FAKE_PRODUCT:-taro}" >&2 ;; serialno) echo "serialno: ABCD1234" >&2 ;; esac; exit 0 ;;
  -w) [ -n "${FAKE_NOF2FS:-}" ] && { echo "Erasing 'userdata' OKAY"; echo "mke2fs ... make_f2fs failed with status 1" >&2; echo "Cannot generate image for userdata" >&2; exit 1; } ;;
esac
case "$*" in *"$FAKE_FAILON"*) [ -n "$FAKE_FAILON" ] && { echo "FAILED (remote: 'injected')" >&2; exit 1; } ;; esac
echo "OKAY [  0.010s]" >&2
EOF
cat > "$T/bin/adb" <<'EOF'
#!/bin/sh
echo "adb $*" >> "$FAKE_LOG"; exit 0
EOF
chmod +x "$T/bin/fastboot" "$T/bin/adb"
export PATH="$T/bin:$PATH" FAKE_LOG=$T/log FAKE_FAILON=
unset OVALTINE_SERIAL SER

img() { # file, header (printf escapes)
  { printf "$2"; head -c 4096 /dev/zero; } > "$1"
}
mkimgs() { # dir, suffix ("_a" for backup names, "" for payload names)
  mkdir -p "$1"
  img "$1/boot$2.img" 'ANDROID!'; img "$1/vendor_boot$2.img" 'VNDRBOOT'
  img "$1/dtbo$2.img" '\xd7\xb7\xab\x1e'; img "$1/vbmeta$2.img" 'AVB0'
}
run() { : > "$T/log"; out=$(timeout 30 bash "$P/tools/back-to-android" "$@" 2>&1); rc=$?; }
writes() { grep -E 'flash|erase|set-active|reboot| -w' "$T/log" | sed 's/^fastboot -s ABCD1234 //' | paste -sd'|' -; }

B="$T/my backup"; mkimgs "$B" _a        # a space in the path on purpose
Y=$T/payload; mkimgs "$Y" ""

# 1. Dry run: checks the phone, writes nothing, prints the plan with erase.
run --images "$B"
[ $rc = 0 ] && [ -z "$(writes)" ] && echo "$out" | grep -q 'would run: fastboot -s ABCD1234 erase userdata' \
  && echo "$out" | grep -q 'would run.*erase metadata' && ! echo "$out" | grep -q ' -w' && ok || no "dry run: rc $rc, $out"

# 2. --run with backup names: the four images, slot a, erase userdata and metadata, reboot. Never -w.
run --images "$B" --run
exp="flash boot_a $B/boot_a.img|flash vendor_boot_a $B/vendor_boot_a.img|flash dtbo_a $B/dtbo_a.img|flash vbmeta_a $B/vbmeta_a.img|--set-active=a|erase userdata|erase metadata|reboot"
[ $rc = 0 ] && [ "$(writes)" = "$exp" ] && echo "$out" | grep -q 'Format data' && ok || no "run: rc $rc, $(writes), $out"

# 3. Payload names work too.
run --images "$Y" --run
[ $rc = 0 ] && writes | grep -q "flash boot_a $Y/boot.img" && ok || no "payload names: rc $rc, $out"

# 4. --wipe format: fastboot -w; its make_f2fs failure (WSL) is reported and the reboot still runs.
FAKE_NOF2FS=1 run --images "$B" --run --wipe format
[ $rc = 0 ] && writes | grep -q -- '-w|reboot$' && echo "$out" | grep -q 'make_f2fs' && ok || no "format + make_f2fs: rc $rc, $(writes), $out"

# 5. --wipe none: no erase.
run --images "$B" --run --wipe none
[ $rc = 0 ] && ! writes | grep -q 'erase\|-w' && ok || no "wipe none: rc $rc, $(writes)"

# 6. A wrong header (a Linux kernel instead of a boot image): refused before fastboot.
W=$T/wrong; mkimgs "$W" _a; img "$W/vendor_boot_a.img" 'ANDROID!'
run --images "$W" --run
[ $rc = 2 ] && [ ! -s "$T/log" ] && echo "$out" | grep -q 'not a vendor_boot image' && ok || no "bad header: rc $rc, $out"

# 7. A missing image.
M=$T/missing; mkimgs "$M" _a; rm "$M/dtbo_a.img"
run --images "$M"; [ $rc = 2 ] && echo "$out" | grep -q 'no dtbo_a.img or dtbo.img' && ok || no "missing: rc $rc, $out"

# 8. Not a 10T: refused before any write.
FAKE_PRODUCT=oriole run --images "$B" --run
[ $rc = 2 ] && [ -z "$(writes)" ] && ok || no "not a 10T: rc $rc, $out"

# 9. No phone in fastboot: --run refuses, a dry run still prints the plan; adb is never asked.
touch "$T/log.nophone"
run --images "$B" --run; r1=$rc
run --images "$B"; r2=$rc; o2=$out
rm -f "$T/log.nophone"
[ $r1 = 2 ] && [ $r2 = 0 ] && echo "$o2" | grep -q 'would run' && ! grep -q '^adb' "$T/log" && ok || no "no phone: $r1 $r2, $o2"

# 10. A failed flash stops before the wipe and the reboot.
FAKE_FAILON="flash vbmeta_a" run --images "$B" --run
[ $rc = 2 ] && ! writes | grep -q 'set-active\|erase\|reboot' && ok || no "failed flash: rc $rc, $(writes)"

# 11. A pinned serial that isn't this phone: refused.
echo OTHER999 > "$P/tmp/phone.serial"
run --images "$B" --run; rm -f "$P/tmp/phone.serial"
[ $rc = 2 ] && [ -z "$(writes)" ] && ok || no "pin: rc $rc, $out"

# 12. Usage errors.
run --run; [ $rc = 2 ] && ok || no "no --images"
run --images "$B" --wipe all; [ $rc = 2 ] && ok || no "--wipe all"

echo "back-to-android: $pass passed, $fail failed"
[ $fail = 0 ]
