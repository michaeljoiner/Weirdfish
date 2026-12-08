#!/bin/bash
# Unit tests for rootfs/overlay/usr/lib/ovaltine/ovaltine-wifi-reset (wedge check, reset refusal, automatic
# reset limits, the journal watcher) with a fake journalctl, nmcli and ping, in dry-run mode.
# Runs on the Mac or the phone, never touches the Wi-Fi chip.   bash tools/test-ovaltine-wifi-reset.sh
HERE=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT=$HERE/rootfs/overlay/usr/lib/ovaltine/ovaltine-wifi-reset
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
# fake journalctl: -f prints $T/follow and exits; anything else prints $T/kmsg
cat > "$T/journalctl" <<'S'
#!/bin/sh
case " $* " in *" -f "*) cat "$FAKE/follow" 2>/dev/null ;; *) cat "$FAKE/kmsg" 2>/dev/null ;; esac
S
cat > "$T/nmcli" <<'S'
#!/bin/sh
case "$*" in *radio*) cat "$FAKE/radio" ;; *) echo "wlp1s0:$(cat "$FAKE/state")"; echo "usb0:connected (externally)" ;; esac
S
cat > "$T/ping" <<'S'
#!/bin/sh
echo "ping $*" >> "$FAKE/pings"; exit "$(cat "$FAKE/ping_rc")"
S
chmod +x "$T/journalctl" "$T/nmcli" "$T/ping"
export FAKE=$T OVALTINE_WIFI_JOURNAL=$T/journalctl OVALTINE_WIFI_NMCLI=$T/nmcli OVALTINE_WIFI_PING=$T/ping \
	OVALTINE_WIFI_GW=192.168.0.1 OVALTINE_WIFI_RUN=$T/run OVALTINE_WIFI_DRYRUN=1 OVALTINE_WIFI_NOLOG=1 OVALTINE_WIFI_GRACE=0
pass=0; fail=0
t() { if eval "$2"; then pass=$((pass + 1)); echo "ok   $1"; else fail=$((fail + 1)); echo "FAIL $1"; cat "$T/out"; fi; }
timeouts() { : > "$T/kmsg"; for i in $(seq 1 "$1"); do echo "ath11k_pci 0000:01:00.0: wmi command 12289 timeout" >> "$T/kmsg"; done; }
setup() { echo "$1" > "$T/radio"; echo "$2" > "$T/state"; echo "$3" > "$T/ping_rc"; timeouts "$4"; rm -rf "$T/run" "$T/pings"; }
run() { bash "$SCRIPT" "$@" > "$T/out" 2>&1; }

setup disabled unavailable 1 9;  run check; t "Wi-Fi off: not wedged" "[ \$? -ne 0 ] || true; grep -q 'not wedged: Wi-Fi is off' '$T/out'"
setup enabled connected 1 2;     run check; rc=$?; t "2 timeouts: not wedged" "[ $rc = 1 ] && grep -q '2 WMI timeouts' '$T/out'"
setup enabled connected 0 5;     run check; rc=$?; t "5 timeouts, gateway answers: not wedged" "[ $rc = 1 ] && grep -q 'gateway answers' '$T/out'"
t "the ping goes over wlp1s0" "grep -q -- '-I wlp1s0' '$T/pings'"
setup enabled connected 1 5;     run check; rc=$?; t "5 timeouts, no answer: wedged" "[ $rc = 0 ] && grep -q '^wedged: 5' '$T/out'"
setup enabled disconnected 0 5;  run check; rc=$?; t "5 timeouts, disconnected: wedged without a ping" "[ $rc = 0 ] && [ ! -e '$T/pings' ]"

setup enabled connected 0 0;     run reset; rc=$?; t "manual reset on a healthy chip is refused" "[ $rc = 3 ] && ! grep -q 'would unbind' '$T/out'"
setup enabled connected 1 6;     run reset; rc=$?; t "manual reset on a wedge runs" "[ $rc = 0 ] && grep -q 'would unbind' '$T/out'"
setup enabled connected 0 0;     run reset --force; rc=$?; t "--force skips the check" "[ $rc = 0 ] && grep -q 'would unbind' '$T/out'"

# watcher: three timeout lines arrive together, the wedge persists: exactly one reset
setup enabled connected 1 5; timeouts 5; cp "$T/kmsg" "$T/follow"
run watch; t "watch: one reset for a burst of lines" "[ \$(grep -c 'would unbind' '$T/out') = 1 ] && [ \"\$(cat '$T/run/count')\" = 1 ]"
# a second burst at once: inside the 30 min gap, logged, no reset
run watch; t "watch: no second reset within 30 min" "! grep -q 'would unbind' '$T/out' && grep -q 'not again yet' '$T/out'"
# after the gap, three per boot at most
echo 3 > "$T/run/count"; echo 0 > "$T/run/last"
run watch; t "watch: no fourth reset in a boot" "! grep -q 'would unbind' '$T/out' && grep -q 'reboot to recover' '$T/out'"
# timeouts that cleared after the grace (the driver's own reset worked): no reset
rm -rf "$T/run"; timeouts 5; cp "$T/kmsg" "$T/follow"; timeouts 1
run watch; t "watch: driver recovered by itself, no reset" "! grep -q 'would unbind' '$T/out' && grep -q 'WMI timeouts seen, not wedged' '$T/out'"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
