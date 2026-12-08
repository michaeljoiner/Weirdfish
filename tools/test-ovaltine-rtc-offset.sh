#!/bin/sh
# Unit tests for rootfs/overlay/usr/lib/ovaltine/ovaltine-rtc-offset with a fake RTC, state file, sync flag and
# clock. Runs on the Mac or the phone, never sets the real clock.   sh tools/test-ovaltine-rtc-offset.sh
HERE=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT=$HERE/rootfs/overlay/usr/lib/ovaltine/ovaltine-rtc-offset
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export OVALTINE_RTC_FILE=$T/since_epoch OVALTINE_RTC_STATE=$T/state/offset OVALTINE_RTC_SYNCED=$T/synchronized \
	OVALTINE_RTC_SET=$T/set OVALTINE_RTC_WAIT=0 OVALTINE_RTC_NOLOG=1
pass=0; fail=0
ok() { pass=$((pass + 1)); echo "ok   $1"; }
bad() { fail=$((fail + 1)); echo "FAIL $1"; [ -f "$T/out" ] && cat "$T/out"; }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
run() { rm -f "$T/set"; OVALTINE_RTC_NOW=$1 sh "$SCRIPT" $2 > "$T/out" 2>&1; }
field() { sed -n "s/^$1=//p" "$OVALTINE_RTC_STATE"; }

WALL=1793226422          # 2026-10-28 15:27 PDT
RTC0=1185632             # rtc0 at that moment (1970-01-14)
OFF=$((WALL - RTC0))

# save
echo $RTC0 > "$T/since_epoch"; rm -f "$T/synchronized"
run $WALL save;            check "save without an NTP sync writes nothing" "[ ! -e '$OVALTINE_RTC_STATE' ]"
touch "$T/synchronized"
run $WALL "save sync";     check "save after a sync stores wall - rtc" "[ \"\$(field offset)\" = $OFF ] && [ \"\$(field rtc)\" = $RTC0 ] && [ \"\$(field reason)\" = sync ]"
echo $((RTC0 + 100)) > "$T/since_epoch"
run $((WALL + 100)) "save sync"; check "same offset a sync later: no rewrite" "[ \"\$(field rtc)\" = $RTC0 ]"
run $((WALL + 103)) "save sync"; check "offset drifted 3 s: rewritten" "[ \"\$(field offset)\" = $((OFF + 3)) ] && [ \"\$(field rtc)\" = $((RTC0 + 100)) ]"
run $((WALL + 103)) "save shutdown"; check "shutdown always writes" "[ \"\$(field reason)\" = shutdown ]"
check "no temp files left" "[ \$(ls '$T/state' | wc -l) -eq 1 ]"

# restore: phone off for 5 days
printf 'offset=%s\nrtc=%s\nwall=%s\nreason=shutdown\n' $OFF $RTC0 $WALL > "$OVALTINE_RTC_STATE"
rm -f "$T/synchronized"
FIVE=$((5 * 86400))
echo $((RTC0 + FIVE + 30)) > "$T/since_epoch"      # 5 days off plus 30 s of boot
run $((WALL + 20)) restore; check "5 days off: clock set to rtc + offset" "[ \"\$(cat '$T/set' 2>/dev/null)\" = $((WALL + FIVE + 30)) ]"
grep -q "moved forward" "$T/out" && ok "restore says how far it moved" || bad "restore says how far it moved"
run $((WALL + FIVE + 3600)) restore; check "clock already later: never backwards" "[ ! -e '$T/set' ] && grep -q 'never backwards' '$T/out'"
run $((WALL + FIVE + 31)) restore; check "within a second of now: no change" "[ ! -e '$T/set' ]"
touch "$T/synchronized"
run $((WALL + 20)) restore; check "already NTP-synced: no change" "[ ! -e '$T/set' ] && grep -q 'already NTP-synced' '$T/out'"
rm -f "$T/synchronized"
echo $((RTC0 - 50)) > "$T/since_epoch"
run $((WALL + 20)) restore; check "RTC went backwards (reset): offset void" "[ ! -e '$T/set' ] && grep -q 'was reset' '$T/out'"
echo $((RTC0 + 4 * 366 * 86400)) > "$T/since_epoch"
run $((WALL + 20)) restore; check "more than 3 years by the RTC: refused" "[ ! -e '$T/set' ] && grep -q 'more than' '$T/out'"
printf 'offset=%s\nrtc=%s\nwall=%s\n' -900000000 $RTC0 $WALL > "$OVALTINE_RTC_STATE"
echo $((RTC0 + 60)) > "$T/since_epoch"
run 1000 restore; check "result before 2026: refused" "[ ! -e '$T/set' ] && grep -q 'outside 2026' '$T/out'"
printf 'garbage\n' > "$OVALTINE_RTC_STATE"
run $((WALL + 20)) restore; check "garbage state file: no change" "[ ! -e '$T/set' ] && grep -q 'no saved offset' '$T/out'"
rm -f "$OVALTINE_RTC_STATE"
run $((WALL + 20)) restore; check "no state file: no change" "[ ! -e '$T/set' ]"
rm -f "$T/since_epoch"
printf 'offset=%s\nrtc=%s\nwall=%s\n' $OFF $RTC0 $WALL > "$OVALTINE_RTC_STATE"
run $((WALL + 20)) restore; check "no RTC: no change" "[ ! -e '$T/set' ] && grep -q 'no RTC' '$T/out'"
echo $((RTC0 + 10)) > "$T/since_epoch"
run $((WALL + 5)) status; check "status changes nothing and shows the plan" "[ ! -e '$T/set' ] && grep -q 'restore would: set' '$T/out'"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
