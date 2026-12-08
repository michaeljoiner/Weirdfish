#!/bin/sh
# Test for `phone-cellular report` and phone-cellular-redact (board #227): stub mmcli, qmicli, nmcli, journalctl and
# friends print modem state full of FAKE identifiers (IMEI, IMSI, ICCID, EID, phone numbers, cell ID, TAC, LAC, IPs,
# MAC, ModemManager's device hash) in the shapes the real tools use. The report must contain none of them, no run of
# 8+ digits, and still keep what a tester report needs (operator, bands, registration, APN, IMS state).
# Runs on the Mac (needs bash 4+ and python3; uses /opt/homebrew/bin/bash if present) or the phone. Touches nothing real.
#   sh tools/test-phone-cellular-report.sh
HERE=$(cd "$(dirname "$0")/.." && pwd)
SBIN=$HERE/rootfs/overlay/usr/local/sbin
BASH5=bash; [ -x /opt/homebrew/bin/bash ] && BASH5=/opt/homebrew/bin/bash
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir "$T/bin"

# The fake identifiers. None of them belongs to a real phone or SIM (IMEI from the GSMA test range, 555 numbers,
# 7700 900xxx UK drama numbers, documentation IP ranges).
IMEI=356938035643809 IMSI=310260987654321 ICCID=8901260987654321098 EID=89049032004008882600012345678901
MSISDN=12065550188 UKNUM="7700 900123" CELLHEX=0A1B2C3D CELLDEC=168496141 TACHEX=7D2A TACDEC=32042 LAC=4711
IP4=192.0.2.77 IP6=2001:db8:aa:bb::1 MAC=02:11:22:33:44:55 DEVHASH=6410aac6edd5ffd6db36313aade2ba01ef14cbb2

stub() { printf '#!/bin/sh\n%s\n' "$2" > "$T/bin/$1"; chmod +x "$T/bin/$1"; }
stub id 'echo 0'
stub timeout 'shift; exec "$@"'
stub pacman 'echo "modemmanager 1.24.0-1"; echo "libqmi 1.36.0-1"'
stub systemctl 'echo active'
stub phone-carrier-profile 'echo "active:  Commercial-TMO (from mcc 310 mnc 260)"; echo "pending: none"'
cat > "$T/bin/mmcli" <<EOF
#!/bin/sh
case "\$*" in
  -L) echo "    /org/freedesktop/ModemManager1/Modem/0 [QUALCOMM INCORPORATED] 0" ;;
  "-m any -K") echo "modem.generic.bearers.value[1]                  : /org/freedesktop/ModemManager1/Bearer/3"
               echo "modem.generic.own-numbers.value[1]              : 55501"
               echo "modem.3gpp.imei                                 : $IMEI" ;;
  "-m any") cat <<M
  General  |              path: /org/freedesktop/ModemManager1/Modem/0
           |         device id: $DEVHASH
  Hardware |      equipment id: $IMEI
  Status   |             state: connected
           |       power state: on
           |       access tech: lte
           |    signal quality: 72% (recent)
  Bands    |           current: eutran-2, eutran-4, eutran-66, eutran-71, ngran-71
  3GPP     |              imei: $IMEI
           |     operator code: 310260
           |     operator name: T-Mobile
           |      registration: home
  Numbers  |               own: +$MSISDN
  SIM      |  primary sim path: /org/freedesktop/ModemManager1/SIM/0
M
  ;;
  "-i any") cat <<M
  General    |                 path: /org/freedesktop/ModemManager1/SIM/0
  Properties |               active: yes
             |                 imsi: $IMSI
             |                iccid: ${ICCID}F
             |                  eid: $EID
             |          operator id: 310260
             |        operator name: T-Mobile
M
  ;;
  "-m any --location-get") cat <<M
  3GPP |     operator code: 310
       |     operator name: 260
       | location area code: $LAC
       | tracking area code: $TACHEX
       |           cell id: $CELLHEX
M
  ;;
  "-b 3") cat <<M
  Properties |                apn: fast.t-mobile.com
             |            ip type: ipv4v6
             |               user: fakeuser
             |           password: fakepass
  IPv4       |            address: $IP4
             |             prefix: 30
  IPv6       |            address: $IP6
M
  ;;
esac
EOF
cat > "$T/bin/qmicli" <<EOF
#!/bin/sh
case "\$*" in
  *--uim-get-slot-status*) printf '  Physical slot 1:\n     Card status: present\n     Slot status: active\n    Logical slot: 1\n           ICCID: $ICCID\n' ;;
  *--nas-get-serving-system*) printf "\tRegistration state: 'registered'\n\tMCC: '310'\n\tMNC: '260'\n\t3GPP location area code: '$LAC'\n\t3GPP cell ID: '$CELLDEC'\n\tLTE tracking area code: '$TACDEC'\n" ;;
  *--nas-get-system-info*) printf "\tLTE service:\n\t\tStatus: 'available'\n\t\tCell ID: '$CELLDEC'\n\t\tTracking Area Code: '$TACDEC'\n\t\teNodeB ID: '658188'\n" ;;
  *--nas-get-rf-band-info*) printf "\tRadio Interface:   'lte'\n\tActive Band Class: 'eutran-66'\n\tActive Channel:    '66986'\n" ;;
  *--imsa-get-ims-registration-status*) printf "\tRegistration status: 'registered'\n" ;;
  *) echo "[qrtr://0] ok" ;;
esac
EOF
cat > "$T/bin/nmcli" <<EOF
#!/bin/sh
case "\$*" in
  "radio wwan") echo enabled ;;
  *"STATE dev") printf 'wlp1s0:wifi:connected\nqrtr0:gsm:connected\n' ;;
  *"c show mobile"*) printf 'yes\nfast.t-mobile.com\nyes\nyes\n' ;;
  *) printf 'GENERAL.STATE: 100 (connected)\nIP4.ADDRESS[1]: $IP4/30\nIP6.ADDRESS[1]: $IP6/64\nIP4.DNS[1]: 10.177.0.34\nGENERAL.HWADDR: $MAC\n' ;;
esac
EOF
cat > "$T/bin/journalctl" <<EOF
#!/bin/sh
cat <<J
[   12.345678] ovaltine phone-cellular[612]: bootloader: project 21842 region 3 sim ssss
[   20.111111] ovaltine ModemManager[700]: <info>  [modem0] own number: +1 (206) 555-0188
[   20.222222] ovaltine ModemManager[700]: <info>  [modem0/sim] ICCID $ICCID IMSI $IMSI
[   21.000000] ovaltine ModemManager[700]: <debug> [modem0] location changed: LAC $LAC, TAC $TACHEX, CI $CELLHEX
[   22.000000] ovaltine phone-cellular[612]: sms from +44 $UKNUM
[   23.000000] ovaltine phone-cellular[612]: data up on $IP4 via $MAC
J
EOF
chmod +x "$T/bin/"*

PATH="$T/bin:$SBIN:$PATH" "$BASH5" "$SBIN/phone-cellular" report > "$T/out" 2> "$T/err"
rc=$?
pass=0 fail=0
ok() { pass=$((pass + 1)); echo "ok   $1"; }
bad() { fail=$((fail + 1)); echo "FAIL $1"; }
[ $rc = 0 ] && ok "report exits 0" || { bad "report exits $rc"; cat "$T/err"; }
for v in "$IMEI" "$IMSI" "$ICCID" "$EID" "$MSISDN" "206) 555-0188" "$UKNUM" "$CELLHEX" "$CELLDEC" "$TACHEX" "$TACDEC" \
         "$LAC" "$IP4" "$IP6" "$MAC" "$DEVHASH" 658188 55501 fakeuser fakepass 10.177.0.34; do
  if grep -qF -- "$v" "$T/out"; then bad "leaks $v: $(grep -F -- "$v" "$T/out" | head -1)"; else ok "removes $v"; fi
done
if grep -qE '(^|[^0-9])[0-9]{8,}' "$T/out"; then bad "a run of 8+ digits survives: $(grep -E '[0-9]{8,}' "$T/out" | head -1)"; else ok "no run of 8+ digits"; fi
for v in T-Mobile 310260 eutran-66 ngran-71 "registration: home" "access tech: lte" fast.t-mobile.com \
         "Registration status: 'registered'" "Commercial-TMO" "project 21842 region 3 sim ssss" "Card status: present" \
         "modemmanager 1.24.0-1" "[   20.111111]" "wlp1s0:wifi:connected" "qrtr0:gsm:connected"; do
  if grep -qF -- "$v" "$T/out"; then ok "keeps $v"; else bad "lost $v"; fi
done
# no filter, no report: with phone-cellular-redact missing it must refuse and print nothing from the stubs
mkdir "$T/nosbin"; cp "$SBIN/phone-cellular" "$T/nosbin/"
PATH="$T/bin:$T/nosbin:/usr/bin:/bin" "$BASH5" "$T/nosbin/phone-cellular" report > "$T/out2" 2>/dev/null
if [ $? != 0 ] && [ ! -s "$T/out2" ]; then ok "refuses without the filter"; else bad "printed without the filter"; fi
echo "$pass passed, $fail failed"
[ $fail = 0 ]
