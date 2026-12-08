#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Tests for tools/wsl-attach (board #44) with a fake usbipd.exe that prints a saved `usbipd list` and logs attach
# calls. No real device is touched.   bash tools/test-wsl-attach.sh
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT=$HERE/tools/wsl-attach
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok() { pass=$((pass+1)); }
no() { fail=$((fail+1)); echo "FAIL: $*"; }

cat > "$T/usbipd" <<'EOF'
#!/bin/sh
case $1 in
  list) cat "$FAKE_LIST" ;;
  attach) echo "$*" >> "$FAKE_LOG"; [ -f "$FAKE_LIST.attachfail" ] && exit 1
          [ -f "$FAKE_LIST.failonce" ] && { rm -f "$FAKE_LIST.failonce"; exit 1; }; exit 0 ;;
  detach) echo "$*" >> "$FAKE_LOG" ;;
esac
EOF
# fastboot in WSL after the attach: the product it reports
cat > "$T/fastboot" <<'EOF'
#!/bin/sh
case "$*" in
  devices) printf 'SER1	fastboot
' ;;
  *"getvar product"*) echo "product: ${FAKE_PRODUCT:-taro}" >&2; echo "Finished." >&2 ;;
esac
EOF
chmod +x "$T/usbipd" "$T/fastboot"
# the gadget as WSL's sysfs shows it once attached
gadget() { rm -rf "$T/sys"; mkdir -p "$T/sys/1-1"; echo 1d6b > "$T/sys/1-1/idVendor"; echo 0104 > "$T/sys/1-1/idProduct"; echo "$1" > "$T/sys/1-1/product"; }
gadget "OnePlus 10T mainline"
export USBIPD=$T/usbipd FAKE_LOG=$T/log FASTBOOT=$T/fastboot SYSFS=$T/sys WSL_ATTACH_TRIES=1

# usbipd 5.x output, with Windows line ends as WSL sees it.
list() { # name, connected rows...
  local f=$T/$1; shift
  { printf 'Connected:\r\nBUSID  VID:PID    DEVICE                                    STATE\r\n'
    for r in "$@"; do printf '%s\r\n' "$r"; done
    printf '\r\nPersisted:\r\nGUID                                  DEVICE\r\n'
    printf '8fede8b1-3664-4bc6-8f6d-4a55c8af6b2d  OnePlus 10T 5G, ADB Interface\r\n'; } > "$f"
  echo "$f"
}
KB='3-2    046d:c52b  Logitech USB Input Device, USB Input Device                Not shared'

# 1. Fastboot, shared: attached with its busid.
F=$(list fb "$KB" '1-2    18d1:d00d  Android Bootloader Interface              Shared')
: > "$T/log"; out=$(FAKE_LIST=$F bash "$SCRIPT" 2>&1); rc=$?
[ $rc = 0 ] && grep -q 'attach --wsl --busid 1-2' "$T/log" && echo "$out" | grep -q 'fastboot' && ok || no "fastboot shared: rc $rc, $out, $(cat "$T/log")"

# 2. Weirdfish gadget, already attached: nothing to do.
F=$(list wf '1-2    1d6b:0104  USB Serial Device (COM14), UsbNcm Host Device #12   Attached' "$KB")
: > "$T/log"; out=$(FAKE_LIST=$F bash "$SCRIPT" 2>&1); rc=$?
[ $rc = 0 ] && [ ! -s "$T/log" ] && echo "$out" | grep -q 'weirdfish): attached' && ok || no "attached: rc $rc, $out"

# 3. Android, not bound: exit 2 with the bind command, no attach.
F=$(list an '2-1    22d9:2769  OnePlus 10T 5G, ADB Interface             Not shared' "$KB")
: > "$T/log"; out=$(FAKE_LIST=$F bash "$SCRIPT" 2>&1); rc=$?
[ $rc = 2 ] && [ ! -s "$T/log" ] && echo "$out" | grep -q 'usbipd bind --busid 2-1' && ok || no "not bound: rc $rc, $out"

# 4. No phone (the keyboard alone, and a persisted phone entry that isn't connected): exit 1.
F=$(list none "$KB")
out=$(FAKE_LIST=$F bash "$SCRIPT" 2>&1); rc=$?
[ $rc = 1 ] && echo "$out" | grep -q 'no 10T' && ok || no "no phone: rc $rc, $out"

# 5. Two phones: refused.
F=$(list two '1-2    18d1:d00d  Android Bootloader Interface   Shared' '1-3    22d9:2769  OnePlus 10T 5G   Shared')
: > "$T/log"; out=$(FAKE_LIST=$F bash "$SCRIPT" 2>&1); rc=$?
[ $rc = 2 ] && [ ! -s "$T/log" ] && echo "$out" | grep -q 'more than one' && ok || no "two phones: rc $rc, $out"

# 6. EDL (05c6:9008) is never picked.
F=$(list edl '1-2    05c6:9008  Qualcomm HS-USB QDLoader 9008   Shared')
: > "$T/log"; out=$(FAKE_LIST=$F bash "$SCRIPT" 2>&1); rc=$?
[ $rc = 1 ] && [ ! -s "$T/log" ] && ok || no "edl: rc $rc, $out"

# 7. "Shared (forced)" counts as shared; --list changes nothing.
F=$(list forced '1-2    18d1:d00d  Android Bootloader Interface   Shared (forced)')
: > "$T/log"; out=$(FAKE_LIST=$F bash "$SCRIPT" --list 2>&1); rc=$?
[ $rc = 0 ] && [ ! -s "$T/log" ] && echo "$out" | grep -q 'would attach' && ok || no "forced/--list: rc $rc, $out"

# 8. --parse reads a file and never runs usbipd.
: > "$T/log"; out=$(USBIPD=/nonexistent bash "$SCRIPT" --parse "$T/fb" 2>&1); rc=$?
[ $rc = 0 ] && echo "$out" | grep -q '1-2 (18d1:d00d, fastboot): would attach' && ok || no "--parse: rc $rc, $out"

# 9. A failed attach is reported, exit 2.
F=$T/fb; touch "$F.attachfail"
out=$(FAKE_LIST=$F bash "$SCRIPT" 2>&1); rc=$?; rm -f "$F.attachfail"
[ $rc = 2 ] && echo "$out" | grep -q 'failed' && ok || no "attach fails: rc $rc, $out"

# 11. Generic ids that aren't a 10T (review of #44): a Pixel in fastboot, another Linux gadget. Attached, checked,
#     given back to Windows, exit 2. The 10T's gadget passes.
F=$(list pix '1-2    18d1:d00d  Android Bootloader Interface   Shared')
: > "$T/log"; out=$(FAKE_LIST=$F FAKE_PRODUCT=husky bash "$SCRIPT" 2>&1); rc=$?
[ $rc = 2 ] && grep -q 'detach --busid 1-2' "$T/log" && echo "$out" | grep -q 'not a OnePlus 10T' && ok || no "pixel: rc $rc, $out"
F=$(list gad '1-4    1d6b:0104  USB Serial Device (COM9)   Shared')
gadget "Some Board"
: > "$T/log"; out=$(FAKE_LIST=$F bash "$SCRIPT" 2>&1); rc=$?
[ $rc = 2 ] && grep -q 'detach --busid 1-4' "$T/log" && ok || no "other gadget: rc $rc, $out"
gadget "OnePlus 10T mainline"
: > "$T/log"; out=$(FAKE_LIST=$F bash "$SCRIPT" 2>&1); rc=$?
[ $rc = 0 ] && ! grep -q detach "$T/log" && ok || no "10T gadget: rc $rc, $out"

# 12. usbipd-win before 4.x says "Attached - Ubuntu": attached, not "not bound".
F=$(list old '1-2    1d6b:0104  USB Serial Device (COM14)   Attached - Ubuntu')
: > "$T/log"; out=$(FAKE_LIST=$F bash "$SCRIPT" 2>&1); rc=$?
[ $rc = 0 ] && [ ! -s "$T/log" ] && echo "$out" | grep -q 'attached' && ok || no "old usbipd: rc $rc, $out"

# 13. --wait: a failed attach is tried again (a device still settling); nothing ever seen: exit 1, said.
F=$T/fb; touch "$F.failonce"
: > "$T/log"; out=$(FAKE_LIST=$F timeout 30 bash "$SCRIPT" --wait 4 2>&1); rc=$?; rm -f "$F.failonce"
[ $rc = 0 ] && [ "$(grep -c 'attach --wsl' "$T/log")" = 2 ] && ok || no "--wait retry: rc $rc, $out, $(cat "$T/log")"
out=$(FAKE_LIST=$T/none timeout 30 bash "$SCRIPT" --wait 1 2>&1); rc=$?
[ $rc = 1 ] && echo "$out" | grep -q 'no 10T was attached' && ok || no "--wait nothing: rc $rc, $out"

# 10. Bad options.
bash "$SCRIPT" --wait x >/dev/null 2>&1; [ $? = 2 ] && ok || no "--wait x"
bash "$SCRIPT" --bogus >/dev/null 2>&1; [ $? = 2 ] && ok || no "--bogus"

echo "wsl-attach: $pass passed, $fail failed"
[ $fail = 0 ]
