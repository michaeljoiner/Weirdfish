#!/bin/bash
# install.sh: copy the keyboard to the phone (/usr/local/lib/phone-osk), build the engine there
# (niced) and install the user unit. Does not switch keyboards; see switch.sh.
# Run from the Mac under the phone lock:
#   port/tools/phone-lock run keyboard --max 15 -- port/keyboard/install.sh
set -euo pipefail
export COPYFILE_DISABLE=1
HERE=$(cd "$(dirname "$0")" && pwd)
PORT=$(dirname "$HERE")
cd "$HERE"
tar -cf - --exclude '__pycache__' --exclude '*.dylib' --exclude '*.so' --exclude '*.dSYM' --exclude fuzz \
    osk engine/kbengine.c engine/kbengine.h engine/Makefile data switch.sh tools/osk-drive.py |
  "$PORT/tools/phone-ssh" 'mkdir -p /usr/local/lib/phone-osk && tar -xf - -C /usr/local/lib/phone-osk --no-same-owner &&
    rm -f /usr/local/lib/phone-osk/data/en.bigrams /usr/local/lib/phone-osk/data/en.trigrams &&
    cd /usr/local/lib/phone-osk/engine && command -v cc >/dev/null && nice -n 10 make -s && ls -la libkbengine.so'
"$PORT/tools/push-overlay" etc/systemd/user/phone-osk.service
"$PORT/tools/phone-ssh" 'su "$(id -nu 1000)" -c "export XDG_RUNTIME_DIR=/run/user/1000 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus; systemctl --user daemon-reload; systemctl --user -q is-active phone-osk && systemctl --user restart phone-osk" ; echo installed'
