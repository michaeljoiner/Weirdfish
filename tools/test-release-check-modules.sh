#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Tests for tools/release/check-modules (board #44), the modules gate rootfs/release.sh --build runs on the image it
# just wrote, and for its wiring in release.sh. Fake root trees only.   bash tools/test-release-check-modules.sh
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
C=$HERE/tools/release/check-modules
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok() { pass=$((pass+1)); }
no() { fail=$((fail+1)); echo "FAIL: $*"; }
K=7.3.0-ovaltine-191

tree() { # name, then: dm=mod|builtin|none, dep=yes|no, ko=yes|no
  local r=$T/$1 dm=$2 dep=$3 ko=$4 d
  d=$r/usr/lib/modules/$K; mkdir -p "$d/kernel/drivers/md" "$d/kernel/drivers/block"
  [ "$ko" = yes ] && : > "$d/kernel/drivers/block/zram.ko.zst"
  [ "$dm" = mod ] && : > "$d/kernel/drivers/md/dm-mod.ko.zst"
  if [ "$dep" = yes ]; then
    echo "kernel/drivers/block/zram.ko.zst:" > "$d/modules.dep"
    [ "$dm" = mod ] && echo "kernel/drivers/md/dm-mod.ko.zst:" >> "$d/modules.dep"
  fi
  [ "$dm" = builtin ] && echo "kernel/drivers/md/dm-mod.ko" > "$d/modules.builtin"
  echo "$r"
}
chk() { out=$(sh "$C" "$@" 2>&1); rc=$?; }

chk "$(tree good mod yes yes)" "$K"
[ $rc = 0 ] && echo "$out" | grep -q '^ok .*has dm-mod' && ok || no "good: $rc $out"
chk "$(tree builtin builtin yes yes)" "$K"
[ $rc = 0 ] && ok || no "builtin: $rc $out"
chk "$(tree nodm none yes yes)" "$K"
[ $rc = 1 ] && echo "$out" | grep -q 'dm-mod is neither' && ok || no "no dm-mod: $rc $out"
chk "$(tree nodep mod no yes)" "$K"
[ $rc = 1 ] && echo "$out" | grep -q 'no modules.dep' && ok || no "no modules.dep: $rc $out"
chk "$T/good" "6.0.0-other"
[ $rc = 1 ] && echo "$out" | grep -q "boot image's kernel is 6.0.0-other" && ok || no "wrong krel: $rc $out"
chk "$T/good"
[ $rc = 0 ] && ok || no "no krel given: $rc $out"
# dm-mod listed but the file is gone
R=$(tree gone mod yes yes); rm "$R/usr/lib/modules/$K/kernel/drivers/md/dm-mod.ko.zst"
chk "$R" "$K"; [ $rc = 1 ] && echo "$out" | grep -q '.ko file is missing' && ok || no "listed but gone: $rc $out"
# 8.2's first upload: an empty /usr/lib/modules
mkdir -p "$T/empty/usr/lib/modules"
chk "$T/empty" "$K"; [ $rc = 1 ] && echo "$out" | grep -q 'holds 0 kernel releases' && ok || no "empty: $rc $out"
# two kernels
R=$(tree two mod yes yes); mkdir -p "$R/usr/lib/modules/6.1.0-old"
chk "$R" "$K"; [ $rc = 1 ] && echo "$out" | grep -q 'holds 2' && ok || no "two kernels: $rc $out"
# REQUIRED_MODULES adds more; underscores match dashes
out=$(REQUIRED_MODULES="dm-mod zram" sh "$C" "$T/good" "$K" 2>&1); [ $? = 0 ] && ok || no "zram required: $out"
out=$(REQUIRED_MODULES="dm_mod" sh "$C" "$T/good" "$K" 2>&1); [ $? = 0 ] && ok || no "dm_mod spelling: $out"
out=$(REQUIRED_MODULES="fastrpc" sh "$C" "$T/good" "$K" 2>&1); [ $? = 1 ] && ok || no "missing fastrpc: $out"
# usage
sh "$C" >/dev/null 2>&1; [ $? = 2 ] && ok || no "usage"
sh "$C" "$T/nonexistent" >/dev/null 2>&1; [ $? = 2 ] && ok || no "no root"

# release.sh runs it in the post-build container check, with the kernel release from out/modules.release.
R=$HERE/rootfs/release.sh
grep -q 'tools/release/check-modules":/check-modules:ro' "$R" && grep -q 'sh /check-modules /m "\$KREL" || bad=1' "$R" \
  && grep -q 'KREL="$(cat "$PORT/out/modules.release"' "$R" && ok || no "release.sh wiring"

echo "check-modules: $pass passed, $fail failed"
[ $fail = 0 ]
