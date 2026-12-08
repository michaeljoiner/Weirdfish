#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Tests for ovaltine-gpu-check (rootfs/overlay/usr/local/sbin, board #29): with the GPU's firmware absent the session
# is not started and the error screen is drawn; with it present nothing changes. Fake firmware folders, a fake splash
# and pkill that log their calls. No phone, no framebuffer.   bash tools/test-gpu-check.sh
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
C=$HERE/rootfs/overlay/usr/local/sbin/ovaltine-gpu-check
OV=$HERE/rootfs/overlay
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok() { pass=$((pass+1)); }
no() { fail=$((fail+1)); echo "FAIL: $*"; }

printf '#!/bin/sh\necho "splash $*" >> %s/log\n' "$T" > "$T/splash"
printf '#!/bin/sh\necho "pkill $*" >> %s/log\n' "$T" > "$T/pkill"
chmod +x "$T/splash" "$T/pkill"
echo "console=ttyMSM0 quiet" > "$T/cmdline"
: > "$T/screen.pam"
export SPLASH=$T/splash PKILL=$T/pkill SCREEN=$T/screen.pam CMDLINE=$T/cmdline STATE=$T/state
mkdir -p "$T/state"

fw() { # dir, files... (relative to the firmware folder)
  local d=$T/$1; shift; mkdir -p "$d"
  for f in "$@"; do mkdir -p "$(dirname "$d/$f")"; echo x > "$d/$f"; done
  echo "$d"
}
Z=qcom/sm8475/oneplus/ovaltine
ALL="qcom/a730_sqe.fw qcom/gmu_gen70000.bin $Z/a730_zap.mdt $Z/a730_zap.b00 $Z/a730_zap.b01 $Z/a730_zap.b02"
export KCONFIG=$T/config.gz KREL=7.3.0-test
printf 'CONFIG_FW_LOADER_COMPRESS=y\nCONFIG_FW_LOADER_COMPRESS_ZSTD=y\nCONFIG_FW_LOADER_COMPRESS_XZ=y\n' | gzip > "$T/config.gz"
run() { : > "$T/log"; out=$(FW_DIR=$1 bash "$C" "${@:2}" 2>&1); rc=$?; }

# 1. Everything there: exit 0, nothing drawn, nothing killed (boot unchanged).
run "$(fw full $ALL)"
[ $rc = 0 ] && [ ! -s "$T/log" ] && [ -z "$out" ] && ok || no "full: rc $rc, $out, $(cat "$T/log")"

# 2. Compressed copies count when the kernel loads them (Arch ships linux-firmware as .zst).
run "$(fw zst qcom/a730_sqe.fw.zst qcom/gmu_gen70000.bin.xz $Z/a730_zap.mdt $Z/a730_zap.b00 $Z/a730_zap.b01 $Z/a730_zap.b02)"
[ $rc = 0 ] && ok || no "compressed: rc $rc, $out"

# 2b. Compressed copies with a kernel that can't load them: missing. With no kernel config to read: not deciding.
printf 'CONFIG_FW_LOADER_COMPRESS=n\n' | gzip > "$T/noz.gz"
KCONFIG=$T/noz.gz run "$T/zst"; [ $rc = 1 ] && echo "$out" | grep -q 'a730_sqe.fw' && ok || no "zst, kernel can't: rc $rc, $out"
KCONFIG=$T/nonexistent run "$T/zst"; [ $rc = 0 ] && echo "$out" | grep -q 'not deciding' && ok || no "zst, no config: rc $rc, $out"

# 2c. Where else the kernel looks: updates/, updates/<release>, <release>, and the old unprefixed microcode name.
D=$(fw alt qcom/gmu_gen70000.bin $Z/a730_zap.mdt $Z/a730_zap.b00 $Z/a730_zap.b01)
mkdir -p "$D/updates/7.3.0-test/$Z" "$D/updates"; echo x > "$D/updates/7.3.0-test/$Z/a730_zap.b02"; echo x > "$D/updates/a730_sqe.fw"
run "$D"; [ $rc = 0 ] && ok || no "kernel search path: rc $rc, $out"

# 3. 8.2's first upload: no phone firmware at all (only the shipped GMU file). Exit 1, the animators stopped first,
#    then the error screen; the log names what is missing and the next step.
run "$(fw none qcom/gmu_gen70000.bin)"
[ $rc = 1 ] && [ "$(paste -sd'|' "$T/log")" = "pkill -x ovaltine-splash|pkill -x splash|splash $T/screen.pam" ] \
  && echo "$out" | grep -q 'qcom/a730_sqe.fw' && echo "$out" | grep -q 'did not finish' && echo "$out" | grep -q 'FIRMWARE.md' \
  && ok || no "none: rc $rc, $out, $(cat "$T/log")"

# 4. Only the zap shader missing: still stops (the GPU needs it as much as the microcode).
run "$(fw nozap qcom/a730_sqe.fw qcom/gmu_gen70000.bin $Z/a730_zap.mdt $Z/a730_zap.b00 $Z/a730_zap.b02)"
[ $rc = 1 ] && echo "$out" | grep -q 'a730_zap.b01' && ! echo "$out" | grep -q 'a730_sqe' && ok || no "zap part: rc $rc, $out"

# 5. An empty file counts as missing.
D=$(fw empty $ALL); : > "$D/qcom/a730_sqe.fw"
run "$D"; [ $rc = 1 ] && ok || no "empty file: rc $rc"

# 6. Installed once, removed later: says so.
touch "$T/state/installed"; run "$T/none"; rm -f "$T/state/installed"
[ $rc = 1 ] && echo "$out" | grep -q 'removed later' && ok || no "removed later: rc $rc, $out"

# 7. --dry-run: says, draws nothing.
run "$T/none" --dry-run
[ $rc = 1 ] && [ ! -s "$T/log" ] && ok || no "dry run: rc $rc, $(cat "$T/log")"

# 8. ovaltine.nosplash: no drawing, still no session.
echo "quiet ovaltine.nosplash" > "$T/cmdline"; run "$T/none"; echo "console=ttyMSM0 quiet" > "$T/cmdline"
[ $rc = 1 ] && [ ! -s "$T/log" ] && ok || no "nosplash: rc $rc, $(cat "$T/log")"

# 9. A splash that fails to draw doesn't change the answer; no firmware folder at all: not deciding (exit 0).
SPLASH=/bin/false run "$T/none"; [ $rc = 1 ] && echo "$out" | grep -q 'could not draw' && ok || no "draw fails: rc $rc"
run "$T/nonexistent"; [ $rc = 0 ] && ok || no "no firmware folder: rc $rc"

# 10. The wiring: greetd's ExecCondition runs it and skips the session on exit 1 only (a script that can't run, 126
#     or 127, must not take the session away: review of #29); the screen exists and has no progress bar; the docs page it names
#     has that section.
EC=$(sed -n 's/^ExecCondition=//p' "$OV/etc/systemd/system/greetd.service.d/10-gpu-firmware.conf")
[ "$EC" = "/bin/sh -c '/usr/local/sbin/ovaltine-gpu-check; [ \$\$? -ne 1 ]'" ] && ok || no "greetd drop-in: $EC"
# the same shell line (systemd turns $$ into $), against scripts that exit 1, 0 and 2 and one that does not exist
cond() { sh -c "$1"'; [ $? -ne 1 ]' 2>/dev/null; echo $?; }
for c in 0 1 2; do printf '#!/bin/sh\nexit %s\n' "$c" > "$T/gc$c"; chmod +x "$T/gc$c"; done
c1=$(cond "$T/gc1") c0=$(cond "$T/gc0") c2=$(cond "$T/gc2") ca=$(cond "$T/absent")
[ "$c1$c0$c2$ca" = 1000 ] && ok || no "ExecCondition exits: 1->$c1 0->$c0 2->$c2 absent->$ca"
P=$OV/usr/local/share/ovaltine/gpufw-missing.pam
[ -f "$P" ] && head -c 120 "$P" | grep -q '^P7' && ! head -c 200 "$P" | grep -q '^# bar' && ok || no "gpufw-missing.pam"
grep -q '^### When the first-boot install fails' "$HERE/docs/FIRMWARE.md" && ok || no "FIRMWARE.md section"
# the files checked are the ones the image's firmware manifest installs (and the device tree asks for)
for f in qcom/a730_sqe.fw qcom/gmu_gen70000.bin $Z/a730_zap.mdt; do
  grep -q "^initramfs/firmware/$f	" "$HERE/tools/firmware/manifest.tsv" && ok || no "$f not in manifest.tsv"
done
grep -q "firmware-name = \"$Z/a730_zap.mdt\"" "$HERE/kernel/dts/sm8475-oneplus-ovaltine.dts" && ok || no "dts zap name"

echo "gpu-check: $pass passed, $fail failed"
[ $fail = 0 ]
