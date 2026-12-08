# SPDX-License-Identifier: MIT
# lib-phone-serial.sh: which phone the flash tools talk to. Sourced (bash 3.2 safe) by deploy, flash-all,
# try-boot, time-boot, time-fbboot and dtb-try. Replaces the serial that used to be hard-coded in each.
#
# Only a OnePlus 10T is ever used. Another phone on the same USB (a Pixel for another project, issue
# #204) must never be adopted, rebooted or flashed.
#
# Order:
#   1. $PORT/tmp/phone.serial (one serial per line), a local pin for this Mac. Not part of the port; never
#      ship it. When it exists it is the allowlist: no other serial is used, $OVALTINE_SERIAL included.
#   2. $OVALTINE_SERIAL, if set (must be in the pin when there is one).
#   3. The only phone in fastboot whose product is "taro", or the only adb phone whose ro.board.platform is
#      "taro" (the 10T's SM8450). Emulators are ignored. Anything else attached is ignored, and with two
#      such phones nothing is guessed: set OVALTINE_SERIAL or write the pin.
# The serial is the fastboot/adb serial number (`fastboot devices`), e.g. 8 hex digits on the 10T.
#
#   phone_serial_init      sets SER from 1, 2 or 3 (3 only if a device is visible now); returns 1 if still unknown
#   phone_in_fastboot      true if our phone is in fastboot; adopts the only 10T in fastboot while SER is unset
#   phone_in_adb           same for adb (Android up, USB debugging on)
#   phone_serial_require   phone_serial_init or exit 2 with a message
#   phone_fastboot_verify  exit 2 unless $SER answers in fastboot as product taro with serialno $SER.
#                          Every tool calls it right before its first flash, erase, boot or set-active.

SER=${SER:-}
PHONE_PRODUCT=taro

_phone_pins() { # the pinned serials, one per line; fails when there is no pin file
	[ -n "${PORT:-}" ] && [ -s "$PORT/tmp/phone.serial" ] || return 1
	tr -d ' \t\r' < "$PORT/tmp/phone.serial" | grep -v '^$'
}

_phone_allowed() { # $1 = serial: fine when there is no pin, else it must be pinned
	local p
	p=$(_phone_pins) || return 0
	printf '%s\n' "$p" | grep -qx "$1"
}

_phone_is_10t() { # $1 = fastboot|adb, $2 = serial
	local v
	if [ "$1" = fastboot ]; then
		v=$(fastboot -s "$2" getvar product 2>&1 | awk '/^product:/{print $2; exit}')
	else
		v=$(adb -s "$2" shell getprop ro.board.platform 2>/dev/null | tr -d '\r')
	fi
	[ "$v" = "$PHONE_PRODUCT" ]
}

_phone_one() { # $1 = fastboot|adb: print the single allowed 10T serial in that mode, fail on 0 or 2+
	local l s ok="" n
	if [ "$1" = fastboot ]; then
		l=$(fastboot devices 2>/dev/null | awk '$2=="fastboot" && $1 !~ /^emulator-/ {print $1}')
	else
		l=$(adb devices 2>/dev/null | awk 'NR>1 && $2=="device" && $1 !~ /^emulator-/ {print $1}')
	fi
	for s in $l; do
		if _phone_allowed "$s" && _phone_is_10t "$1" "$s"; then ok="$ok $s"
		else echo "phone-serial: ignoring $1 device $s (not a 10T, or not in the pin)" >&2; fi
	done
	[ -n "$ok" ] || return 1
	n=$(echo $ok | wc -w | tr -d ' ')
	if [ "$n" != 1 ]; then
		echo "phone-serial: $n 10Ts in $1 ($(echo $ok)); set OVALTINE_SERIAL or write port/tmp/phone.serial" >&2
		return 1
	fi
	echo $ok
}

_phone_refuse() {
	echo "phone-serial: refusing $1: not in port/tmp/phone.serial ($(echo $(_phone_pins)))" >&2
	exit 2
}

phone_serial_init() {
	if [ -n "$SER" ]; then _phone_allowed "$SER" || _phone_refuse "$SER"; return 0; fi
	if [ -n "${OVALTINE_SERIAL:-}" ]; then
		_phone_allowed "$OVALTINE_SERIAL" || _phone_refuse "OVALTINE_SERIAL=$OVALTINE_SERIAL"
		SER=$OVALTINE_SERIAL; return 0
	fi
	local p
	if p=$(_phone_pins); then
		if [ "$(printf '%s\n' "$p" | wc -l | tr -d ' ')" = 1 ]; then SER=$p; return 0; fi
		# several pins: take the one attached now
		SER=$(_phone_one fastboot) || SER=$(_phone_one adb) || { SER=""; return 1; }
		return 0
	fi
	local s
	s=$(_phone_one fastboot) || s=$(_phone_one adb) || return 1
	SER=$s
	echo "phone-serial: using $SER (the only 10T attached; set OVALTINE_SERIAL or the pin to fix one)" >&2
}

phone_in_fastboot() {
	if [ -z "$SER" ]; then
		local s
		s=$(_phone_one fastboot) || return 1
		SER=$s
		echo "phone-serial: using fastboot device $SER" >&2
		return 0
	fi
	fastboot devices 2>/dev/null | awk '{print $1}' | grep -qx "$SER"
}

phone_in_adb() {
	if [ -z "$SER" ]; then
		local s
		s=$(_phone_one adb) || return 1
		SER=$s
		echo "phone-serial: using adb device $SER" >&2
		return 0
	fi
	adb devices 2>/dev/null | awk 'NR>1 && $2=="device" {print $1}' | grep -qx "$SER"
}

phone_serial_require() {
	phone_serial_init && return 0
	echo "phone-serial: no 10T found in fastboot or adb; connect it, set OVALTINE_SERIAL or write port/tmp/phone.serial" >&2
	exit 2
}

phone_fastboot_verify() {
	[ -n "$SER" ] || { echo "phone-serial: no serial; not flashing" >&2; exit 2; }
	_phone_allowed "$SER" || _phone_refuse "$SER"
	local prod sn
	# getvar on a serial that is not in fastboot waits forever ("< waiting for ... >"): look first
	fastboot devices 2>/dev/null | awk '$2=="fastboot" {print $1}' | grep -qx "$SER" \
		|| { echo "phone-serial: $SER is not in fastboot; not flashing" >&2; exit 2; }
	prod=$(fastboot -s "$SER" getvar product 2>&1 | awk '/^product:/{print $2; exit}')
	sn=$(fastboot -s "$SER" getvar serialno 2>&1 | awk '/^serialno:/{print $2; exit}')
	if [ "$prod" != "$PHONE_PRODUCT" ] || [ "$sn" != "$SER" ]; then
		echo "phone-serial: fastboot $SER answers product '$prod' serialno '$sn', not a 10T ($PHONE_PRODUCT); not flashing" >&2
		exit 2
	fi
}
