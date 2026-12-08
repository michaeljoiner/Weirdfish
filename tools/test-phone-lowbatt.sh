#!/bin/sh
# Unit tests for rootfs/overlay/usr/local/sbin/phone-lowbatt with a fake sysfs and stub systemctl/systemd-run.
# Runs on the Mac or the phone, touches nothing real, never powers anything off.   sh tools/test-phone-lowbatt.sh
HERE=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT=$HERE/rootfs/overlay/usr/local/sbin/phone-lowbatt
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
B=$T/sys/class/power_supply/qcom-battmgr-bat; G=$T/sys/bus/auxiliary/devices/pmic_glink.power-supply.0
mkdir -p "$B" "$G"
cat > "$T/systemctl" <<'S'
#!/bin/sh
echo "systemctl $*" >> "$T_LOG"
case "$*" in *list-units*) [ -n "$T_PENDING" ] && echo "phone-lowbatt-watch-1.timer loaded active waiting x" ;; esac
exit 0
S
cat > "$T/systemd-run" <<'S'
#!/bin/sh
echo "systemd-run $*" >> "$T_LOG"
S
chmod +x "$T/systemctl" "$T/systemd-run"
pass=0; fail=0
# set STATUS CAP CUR_uA V_uV [VOL_MIN_mV]
set_bat() {
	echo "$1" > "$B/status"; echo "$2" > "$B/capacity"; echo "$3" > "$B/current_now"; echo "$4" > "$B/voltage_now"
	if [ -n "$5" ]; then printf 'len=528\nvol_min=%s\n' "$5" > "$G/oem_gauge"; else rm -f "$G/oem_gauge"; fi
}
# run NAME EXPECT(off|arm|none|force) [env...]
run() {
	name=$1; want=$2; shift 2
	: > "$T/log"
	env T_LOG="$T/log" T_PENDING="$PEND" PHONE_LOWBATT_SYSFS="$T/sys" PHONE_LOWBATT_WAIT=0 PHONE_LOWBATT_FORCE_AFTER=0 \
		PHONE_LOWBATT_SYSTEMCTL="$T/systemctl" PHONE_LOWBATT_SYSTEMD_RUN="$T/systemd-run" "$@" sh "$SCRIPT" > "$T/out" 2>&1
	got=none
	grep -q 'poweroff' "$T/log" && got=off
	grep -q 'systemd-run' "$T/log" && got=arm
	[ -n "$PHONE_LOWBATT_DRYRUN" ] && :
	if [ "$got" = "$want" ]; then pass=$((pass+1)); echo "ok   $name"; else fail=$((fail+1)); echo "FAIL $name: want $want got $got"; cat "$T/out" "$T/log"; fi
}
PEND=

set_bat Discharging 3 0 3290000;            run "at limit, no load, powers off" off
set_bat Discharging 3 0 3300000;            run "exactly at limit powers off" off
set_bat Discharging 3 0 3310000;            run "just above limit does not power off (arms watch)" arm
set_bat Discharging 3 0 3290000 3280;       run "weaker cell (vol_min) below limit powers off" off
set_bat Discharging 3 0 3290000 3400;       run "vol_min higher than voltage_now: uses the lower, powers off" off
set_bat Discharging 3 0 3350000 3295;       run "voltage_now ok but weak cell at 3295: powers off" off
set_bat Discharging 12 2000000 3250000;     run "2 A load, sag comp 60 mV: 3.25 V reads 3.31, no power off" arm
set_bat Discharging 12 2000000 3230000;     run "2 A load: 3.23 V + 60 mV = 3.29, powers off" off
set_bat Discharging 12 6000000 3170000;     run "6 A burst, comp capped at 120 mV: 3.17 V is the floor, powers off" off
set_bat Discharging 12 6000000 3190000;     run "6 A burst at 3.19 V: capped comp gives 3.31, no power off" arm
set_bat Discharging 20 3000000 3500000;     run "above the zone: nothing" none
set_bat Discharging 14 0 3800000;           run "14% but healthy voltage: arms watch (percent zone)" arm
set_bat Discharging 40 0 3800000;           run "40% 3.8 V: nothing" none
set_bat Charging 3 -1500000 3250000;        run "charging (current negative): no power off, no watch" none
set_bat Full 100 0 3250000;                 run "not discharging at low voltage: nothing" none
set_bat Charging 3 800000 3250000;          run "status Charging but pack draining 800 mA: treated as discharging, powers off" off
set_bat Discharging 3 0 0;                  run "voltage 0 (garbage): never low, keeps watching (3%)" arm
set_bat Discharging 3 0 "";                 run "voltage empty: never low, keeps watching" arm
set_bat Discharging 3 0 3290000 0;          run "vol_min 0 ignored, voltage_now decides" off
rm -rf "$B"/*; run "unreadable sysfs: nothing" none
set_bat Discharging 3 0 3350000;            PEND=1 run "pending watch timer: no second one" none
PEND=
set_bat Discharging 14 0 3800000;           run "headroom (3.80 V): watch timer every 600 s" arm
grep -q -- '--on-active=600' "$T/log" && { pass=$((pass+1)); echo "ok   headroom period is 600 s"; } || { fail=$((fail+1)); echo "FAIL headroom period"; cat "$T/log"; }
set_bat Discharging 3 0 3350000;            run "near the limit (3.35 V): watch timer every 120 s" arm
grep -q -- '--on-active=120' "$T/log" && { pass=$((pass+1)); echo "ok   near-limit period is 120 s"; } || { fail=$((fail+1)); echo "FAIL near-limit period"; cat "$T/log"; }
PEND=
set_bat Discharging 3 0 3290000;            run "dry run does not call systemctl" none PHONE_LOWBATT_DRYRUN=1
grep -q 'DRY RUN, would power off' "$T/out" && { pass=$((pass+1)); echo "ok   dry run says it would power off"; } || { fail=$((fail+1)); echo "FAIL dry run message"; }
set_bat Discharging 3 0 3350000 3340;       run "dry run arm" none PHONE_LOWBATT_DRYRUN=1
grep -q 'would arm' "$T/out" && { pass=$((pass+1)); echo "ok   dry run says it would arm"; } || { fail=$((fail+1)); echo "FAIL dry run arm message"; }
# second sample recovers (spike): first read low, second high. Fake by a stub sleep that rewrites the voltage.
set_bat Discharging 3 0 3290000
cat > "$T/sleep" <<S
#!/bin/sh
echo 3600000 > "$B/voltage_now"
S
chmod +x "$T/sleep"
: > "$T/log"
PATH="$T:$PATH" T_LOG="$T/log" PHONE_LOWBATT_SYSFS="$T/sys" PHONE_LOWBATT_SYSTEMCTL="$T/systemctl" PHONE_LOWBATT_SYSTEMD_RUN="$T/systemd-run" sh "$SCRIPT" >/dev/null 2>&1
if grep -q poweroff "$T/log"; then fail=$((fail+1)); echo "FAIL spike: powered off on one low read"; else pass=$((pass+1)); echo "ok   spike (second read recovers): no power off"; fi
grep -q systemd-run "$T/log" && { pass=$((pass+1)); echo "ok   spike in the zone still arms the watch timer"; } || { fail=$((fail+1)); echo "FAIL spike: no watch timer after the second read"; cat "$T/log"; }
# forced path: poweroff request then still alive
set_bat Discharging 3 0 3290000
: > "$T/log"; rm -f "$T/sleep"
T_LOG="$T/log" PHONE_LOWBATT_SYSFS="$T/sys" PHONE_LOWBATT_WAIT=0 PHONE_LOWBATT_FORCE_AFTER=0 PHONE_LOWBATT_SYSTEMCTL="$T/systemctl" sh "$SCRIPT" >/dev/null 2>&1
[ "$(grep -c poweroff "$T/log")" = 2 ] && grep -q -- '--ignore-inhibitors poweroff' "$T/log" && grep -q -- '--force poweroff' "$T/log" \
	&& { pass=$((pass+1)); echo "ok   poweroff ignores inhibitors, then forces"; } || { fail=$((fail+1)); echo "FAIL poweroff sequence"; cat "$T/log"; }
# --check
set_bat Discharging 12 2000000 3250000 3240
out=$(PHONE_LOWBATT_SYSFS="$T/sys" sh "$SCRIPT" --check); echo "$out"
echo "$out" | grep -q 'cell 3240000 uV' && { pass=$((pass+1)); echo "ok   --check reports the weaker cell"; } || { fail=$((fail+1)); echo "FAIL --check"; }
echo "pass $pass fail $fail"; [ "$fail" = 0 ]
