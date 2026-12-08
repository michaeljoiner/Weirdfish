#!/bin/sh
# pin-restart.sh: with a lock screen PIN the phone comes up locked after a phone-server restart and after a boot
# (issue #191), the PIN is checked by PAM (phone-pin), wrong PINs get growing delays, and the lock is a real
# session lock (phone-locker). Root on the phone, under tools/phone-lock, owner idle, screen lit.
# Sets a temporary test PIN only when none is set (a trap always removes it again with `phone-pin clear`) and never
# restarts phone-shell. The test PIN is 4821.
TOK=""; [ -r "${PHONE_API_HEADER:-/run/user/1000/phone-api-header}" ] && TOK="-H @${PHONE_API_HEADER:-/run/user/1000/phone-api-header}"   # the API token (issue #840)
A=127.0.0.1:7777
U="export XDG_RUNTIME_DIR=/run/user/1000 HYPRLAND_INSTANCE_SIGNATURE=\$(ls -t /run/user/1000/hypr | head -1) WAYLAND_DISPLAY=wayland-1;"
as() { su - "$(id -nu 1000)" -c "$U $*"; }
P() { curl -s $TOK  -m 8 -o /dev/null -w "%{http_code}" -X POST $A$1 -H content-type:application/json -d "$2"; }
st() { curl -s $TOK  -m 3 $A/api/status | grep -o '"locked":[a-z]*'; }
locker() { as systemctl --user is-active phone-locker; }
restart() { as systemctl --user restart phone-server; i=0; until curl -s $TOK  -m 1 -o /dev/null $A/api/status || [ $i -ge 40 ]; do sleep 0.25; i=$((i + 1)); done; }
fail=0; check() { if [ "$2" = "$3" ]; then echo "ok   $1: $2"; else echo "FAIL $1: $2 (want $3)"; fail=$((fail + 1)); fi; }
[ -e /var/lib/phone-lock/pin-set ] && { echo "a PIN is set already: not touching it"; exit 1; }
trap 'phone-pin clear >/dev/null; echo "test PIN removed: $(phone-pin status)"' EXIT
check "set the PIN" "$(P /api/security/pin '{"action":"set","pin":"4821"}')" 200
check "pin is in shadow, hashed" "$(grep -c '^phonepin:\$' /etc/shadow)" 1
check "pam says yes" "$(phone-pin check 4821 | grep -o '"ok": true')" '"ok": true'
P /api/lock '{}' >/dev/null; sleep 4
check "locked" "$(st)" '"locked":true'
check "locker running (session lock held)" "$(locker)" active
check "navigate while locked" "$(P /api/navigate '{"view":"settings"}')" 423
check "unlock without the PIN" "$(P /api/seen '{}')" 403
check "wrong PIN" "$(P /api/seen '{"pin":"0000"}')" 403
check "unlock with the PIN" "$(P /api/seen '{"pin":"4821"}') $(st)" '200 "locked":false'
sleep 3
check "locker gone after the unlock" "$(locker)" inactive
# growing delays: 4 more wrong tries, the fifth wrong one starts the 30 s wait
P /api/lock '{}' >/dev/null
for i in 1 2 3 4 5; do P /api/seen '{"pin":"1111"}' >/dev/null; done
check "wait after 5 wrong PINs" "$(P /api/seen '{"pin":"4821"}')" 429
phone-pin clear >/dev/null; P /api/lock '{}' >/dev/null
# the server restart keeps the lock
P /api/security/pin '{"action":"set","pin":"4821"}' >/dev/null
restart
check "server after a restart" "$(st)" '"locked":true'
check "unlock with the PIN" "$(P /api/seen '{"pin":"4821"}') $(st)" '200 "locked":false'
rm -f /run/user/1000/phone-locked /run/user/1000/phone-unlocked-boot; restart       # what a boot looks like
check "server after a boot-like start" "$(st)" '"locked":true'
sleep 3
P /api/seen '{"pin":"4821"}' >/dev/null
check "remove needs the PIN" "$(P /api/security/pin '{"action":"remove","old":"9999"}')" 403
check "remove with the PIN" "$(P /api/security/pin '{"action":"remove","old":"4821"}')" 200
restart
check "no PIN: a restart keeps it unlocked" "$(st)" '"locked":false'
sleep 3
echo "pin-restart: $fail failed"
exit $fail
