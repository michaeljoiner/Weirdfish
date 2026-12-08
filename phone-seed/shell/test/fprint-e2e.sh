#!/bin/sh
# fprint-e2e.sh: runs shell/test/fprint.test.mjs against a real fpjvd with the fake backend on a private D-Bus.
# On the phone, as root:  sh ~/phone/shell/test/fprint-e2e.sh
# The private bus, the daemon and a scratch HOME (with a brightnessctl stand-in) are removed afterwards. The real
# system bus, the sensor, /var/lib/fp-jv, the backlight and the lock screen are not touched.
# FPJVD and FAKE override the installed paths; the helper and the node code come from the checkout this file is in.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
FPJVD=${FPJVD:-/usr/local/sbin/fpjvd}
FAKE=${FAKE:-/usr/local/libexec/fpjv-backend-fake}
T=$(mktemp -d /tmp/fprint-e2e.XXXXXX)
BUSPID= DPID=
cleanup() { [ -n "$DPID" ] && kill "$DPID" 2>/dev/null; [ -n "$BUSPID" ] && kill "$BUSPID" 2>/dev/null; sleep 0.5; rm -rf "$T"; }
trap cleanup EXIT
mkdir -p "$T/home/.local/bin" "$T/fake" "$T/state"
cat > "$T/bus.conf" <<XML
<busconfig><type>session</type><listen>unix:path=$T/bus</listen><auth>EXTERNAL</auth>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/><allow user="*"/></policy></busconfig>
XML
dbus-daemon --config-file "$T/bus.conf" --nofork &
BUSPID=$!
i=0; while [ ! -S "$T/bus" ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done
ADDR=unix:path=$T/bus
cat > "$T/home/.local/bin/brightnessctl" <<SH
#!/bin/sh
case "\$*" in
  *get*) echo 1000 ;;
  *set*) echo "set \$(echo "\$*" | sed 's/.*set //')" >> "$T/home/brightness.log" ;;
esac
SH
chmod +x "$T/home/.local/bin/brightnessctl"
FPJVD_HW=0 FPJVD_POLICY=phone-pin FPJVD_PIN_SOCK=$T/pin.sock FPJVD_BUS=session DBUS_SESSION_BUS_ADDRESS=$ADDR FPJVD_BACKEND=$FAKE FPJVD_DIR=$T/state FPJV_FAKE_DIR=$T/fake \
  FPJVD_USER=${FPJVD_USER:-phoneuser} FPJVD_IDLE=3 FPJV_FAKE_OPEN_DELAY=0.2 FPJV_FAKE_CAPTURE_DELAY=0.1 "$FPJVD" &
DPID=$!
sleep 1
PHONE_PIN_SOCK=$T/pin.sock DBUS_SYSTEM_BUS_ADDRESS=$ADDR FPJV_FAKE_DIR=$T/fake HOME=$T/home USER=phoneuser node "$HERE/fprint.test.mjs"
