#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Tests for tools/prepare-slots.sh (board #8) with a fake fastboot and a fake adb that log every call and keep the
# phone's state in files. No real device is touched.   bash tools/test-prepare-slots.sh
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT=$HERE/tools/prepare-slots.sh
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/st"
pass=0 fail=0

# The fake phone. st/mode: adb|fastboot|none; st/<name>: a getvar or getprop value; st/extra: a second device line.
cat > "$T/bin/fastboot" <<'EOF'
#!/bin/sh
S=$FAKE_ST; echo "fastboot $*" >> "$S/log"
v() { cat "$S/$1" 2>/dev/null; }
[ "$1" = -s ] && shift 2
case $1 in
  devices) [ "$(v mode)" = fastboot ] && printf '%s\tfastboot\n' "$(v serial)"; [ -f "$S/extra-fb" ] && printf 'OTHER1\tfastboot\n'; exit 0 ;;
  getvar) val=$(v "fb-$2"); [ -n "$val" ] || val=$(v "$2")
          if [ -f "$S/bootloader-prefix" ]; then echo "(bootloader) $2: $val" >&2; else echo "$2: $val" >&2; fi
          echo "Finished. Total time: 0.001s" >&2; exit 0 ;;
esac
case "$*" in *"$(v failon)"*) [ -n "$(v failon)" ] && { echo "FAILED (remote: 'injected')" >&2; exit 1; } ;; esac
echo "OKAY [  0.010s]" >&2
EOF
cat > "$T/bin/adb" <<'EOF'
#!/bin/sh
S=$FAKE_ST; echo "adb $*" >> "$S/log"
v() { cat "$S/$1" 2>/dev/null; }
[ "$1" = -s ] && shift 2
case $1 in
  devices) echo "List of devices attached"; [ "$(v mode)" = adb ] && printf '%s\tdevice\n' "$(v serial)"; [ -f "$S/extra-adb" ] && printf 'OTHER2\tdevice\n'; exit 0 ;;
  shell) [ "$2" = getprop ] && { printf '%s\r\n' "$(v "$3")"; exit 0; } ;;
  reboot) [ "$2" = bootloader ] && { echo fastboot > "$S/mode"; exit 0; } ;;
esac
exit 1
EOF
chmod +x "$T/bin/fastboot" "$T/bin/adb"
printf 'AVB0rest-of-a-vbmeta-image' > "$T/vbmeta.img"
printf 'NOPE' > "$T/bad.img"
printf '\327\267\253\036dtbo-body' > "$T/dtbo.img"

phone() { # phone MODE: a CPH2417 on taro, unlocked, in the bootloader's fastboot
  rm -f "$T"/st/*
  echo "$1" > "$T/st/mode"; echo 1a2b3c4d > "$T/st/serial"
  echo taro > "$T/st/ro.board.platform"; echo CPH2417 > "$T/st/ro.product.model"
  echo taro > "$T/st/product"; echo 1a2b3c4d > "$T/st/serialno"; echo no > "$T/st/is-userspace"
  echo yes > "$T/st/unlocked"; echo a > "$T/st/current-slot"; : > "$T/st/log"
}
run() { # run ARGS...: sets rc and out
  out=$(cd "$T" && FAKE_ST="$T/st" PATH="$T/bin:$PATH" PREPARE_SLOTS_WAIT=6 bash "$SCRIPT" "$@" 2>&1 </dev/null); rc=$?
}
t() { # t NAME CONDITION...
  local name=$1; shift
  if "$@"; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL: $name"; echo "$out" | sed 's/^/    /'; echo "    log:"; sed 's/^/      /' "$T/st/log"; fi
}
writes() { grep -cE 'fastboot .*(flash|erase|set-active|flashing|oem)|adb .*reboot' "$T/st/log"; }
nowrites() { [ "$(writes)" = 0 ]; }
has() { grep -qF -- "$1" "$T/st/log"; }
says() { printf '%s\n' "$out" | grep -qF -- "$1"; }

# --- refusals before any device is asked ---
phone adb; run
t "no --vbmeta refused" [ "$rc" = 2 ]; t "no --vbmeta: nothing written" nowrites
phone adb; run --vbmeta "$T/bad.img" --run
t "a file without the AVB0 header is refused" [ "$rc" = 2 ]; t "bad vbmeta: nothing written" nowrites
phone adb; run --vbmeta "$T/vbmeta.img" --dtbo "$T/bad.img" --run
t "a dtbo file without the DTBO header is refused" [ "$rc" = 2 ]
phone adb; run --vbmeta "$T/vbmeta.img" --slot c
t "a slot other than a, b, none is refused" [ "$rc" = 2 ]

# --- from Android, dry run (the default) ---
phone adb; run --vbmeta "$T/vbmeta.img"
t "dry run from adb succeeds" [ "$rc" = 0 ]
t "dry run writes nothing and does not reboot" nowrites
t "dry run reads the model" has "adb -s 1a2b3c4d shell getprop ro.product.model"
t "dry run shows the reboot and every write" says "would run: adb -s 1a2b3c4d reboot bootloader"
t "dry run shows vbmeta_b" says "would run: fastboot -s 1a2b3c4d --disable-verification flash vbmeta_b $T/vbmeta.img"
t "dry run shows the slot" says "would run: fastboot -s 1a2b3c4d --set-active=b"

# --- from Android, --run ---
phone adb; run --vbmeta "$T/vbmeta.img" --run
t "run from adb succeeds" [ "$rc" = 0 ]
t "reboots to the bootloader" has "adb -s 1a2b3c4d reboot bootloader"
t "vbmeta_a with verification off" has "fastboot -s 1a2b3c4d --disable-verification flash vbmeta_a $T/vbmeta.img"
t "vbmeta_b with verification off" has "fastboot -s 1a2b3c4d --disable-verification flash vbmeta_b $T/vbmeta.img"
t "dtbo_a erased" has "fastboot -s 1a2b3c4d erase dtbo_a"
t "dtbo_b erased" has "fastboot -s 1a2b3c4d erase dtbo_b"
t "slot b set active" has "fastboot -s 1a2b3c4d --set-active=b"
t "exactly the reboot and five writes" [ "$(writes)" = 6 ]
t "no reboot out of fastboot" bash -c "! grep -q 'fastboot .*reboot' '$T/st/log'"
t "only vbmeta and dtbo partitions are written" bash -c "! grep -E 'fastboot .*(flash|erase) ' '$T/st/log' | grep -vqE ' (vbmeta|dtbo)_[ab]( |\$)'"
every_write_shown() { local l; while IFS= read -r l; do printf '%s\n' "$out" | grep -qxF "+ $l" || return 1; done < <(grep -E 'flash|erase|set-active|reboot' "$T/st/log"); }
t "every write was printed before it ran" every_write_shown
t "the fastboot checks ran" has "fastboot -s 1a2b3c4d getvar is-userspace"

# --- options ---
phone adb; run --vbmeta "$T/vbmeta.img" --dtbo "$T/dtbo.img" --slot none --run
t "--dtbo FILE flashes both dtbo" has "fastboot -s 1a2b3c4d flash dtbo_b $T/dtbo.img"
t "--dtbo FILE: no erase" bash -c "! grep -q 'erase' '$T/st/log'"
t "--slot none: no set-active" bash -c "! grep -q 'set-active' '$T/st/log'"
phone adb; run --vbmeta "$T/vbmeta.img" --slot a --run
t "--slot a" has "fastboot -s 1a2b3c4d --set-active=a"

# --- the phone must be a 10T, the CPH2417 unless asked ---
phone adb; echo CPH2415 > "$T/st/ro.product.model"; run --vbmeta "$T/vbmeta.img" --run
t "a CPH2415 is refused without --accept-other-model" [ "$rc" = 2 ]; t "CPH2415: nothing written" nowrites
phone adb; echo CPH2415 > "$T/st/ro.product.model"; run --vbmeta "$T/vbmeta.img" --run --accept-other-model
t "a CPH2415 with --accept-other-model" [ "$rc" = 0 ]
phone adb; echo LE2115 > "$T/st/ro.product.model"; run --vbmeta "$T/vbmeta.img" --run --accept-other-model
t "another phone's model is always refused" [ "$rc" = 2 ]; t "other model: nothing written" nowrites
phone adb; echo lahaina > "$T/st/ro.board.platform"; run --vbmeta "$T/vbmeta.img" --run
t "a platform other than taro is refused" [ "$rc" = 2 ]; t "other platform: nothing written" nowrites
phone adb; run --vbmeta "$T/vbmeta.img" --run --model CPH2413
t "--model that differs from Android's is refused" [ "$rc" = 2 ]

# --- exactly one device ---
phone adb; touch "$T/st/extra-adb"; run --vbmeta "$T/vbmeta.img" --run
t "two devices are refused" [ "$rc" = 2 ]; t "two devices: nothing written" nowrites
t "two devices: refused for being two" says "2 devices connected"
phone fastboot; touch "$T/st/extra-adb"; run --vbmeta "$T/vbmeta.img" --run --model CPH2417
t "one in fastboot and one in adb are refused" [ "$rc" = 2 ]; t "fastboot + adb: refused for being two" says "2 devices connected"
phone fastboot; touch "$T/st/extra-fb"; run --vbmeta "$T/vbmeta.img" --run --model CPH2417
t "two in fastboot are refused" says "2 devices connected"; t "two in fastboot: nothing written" nowrites
phone none; run --vbmeta "$T/vbmeta.img"
t "no device is refused" [ "$rc" = 2 ]
phone adb; run --vbmeta "$T/vbmeta.img" --serial 99999 --run
t "--serial that is not the connected phone is refused" [ "$rc" = 2 ]; t "wrong serial: nothing written" nowrites

# --- already in fastboot ---
phone fastboot; run --vbmeta "$T/vbmeta.img" --run
t "fastboot without --model is refused" [ "$rc" = 2 ]; t "no model: nothing written" nowrites
phone fastboot; run --vbmeta "$T/vbmeta.img" --model CPH2417
t "fastboot dry run with --model" [ "$rc" = 0 ]; t "fastboot dry run writes nothing" nowrites
t "fastboot dry run reads product" has "fastboot -s 1a2b3c4d getvar product"
phone fastboot; touch "$T/st/bootloader-prefix"; run --vbmeta "$T/vbmeta.img" --model CPH2417 --run
t "'(bootloader) product: taro' is understood" [ "$rc" = 0 ]
phone fastboot; echo kona > "$T/st/product"; run --vbmeta "$T/vbmeta.img" --model CPH2417 --run
t "fastboot product other than taro is refused" [ "$rc" = 2 ]; t "other product: nothing written" nowrites
phone fastboot; echo yes > "$T/st/is-userspace"; run --vbmeta "$T/vbmeta.img" --model CPH2417 --run
t "fastbootd is refused" [ "$rc" = 2 ]; t "fastbootd: nothing written" nowrites
phone fastboot; echo no > "$T/st/unlocked"; run --vbmeta "$T/vbmeta.img" --model CPH2417 --run
t "a locked bootloader is refused" [ "$rc" = 2 ]; t "locked: nothing written" nowrites
phone fastboot; echo 5555 > "$T/st/fb-serialno"; run --vbmeta "$T/vbmeta.img" --model CPH2417 --run
t "a serialno that differs is refused" [ "$rc" = 2 ]; t "serial mismatch: nothing written" nowrites

# --- a failing write stops the rest ---
phone fastboot; echo "flash vbmeta_b" > "$T/st/failon"; run --vbmeta "$T/vbmeta.img" --model CPH2417 --run
t "a failed flash exits 1" [ "$rc" = 1 ]
t "nothing after the failed step" bash -c "! grep -qE 'dtbo|set-active' '$T/st/log'"

# --- the phone never shows up in fastboot after the reboot ---
phone adb; sed -i.bak 's/echo fastboot > "\$S\/mode"/echo none > "$S\/mode"/' "$T/bin/adb"
run --vbmeta "$T/vbmeta.img" --run
t "no fastboot after the reboot: refused" [ "$rc" = 2 ]; t "no fastboot: nothing written" bash -c "! grep -qE 'fastboot .*(flash|erase|set-active)' '$T/st/log'"

echo "$pass ok, $fail failed"
[ "$fail" -eq 0 ]
