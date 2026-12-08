#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# prepare-slots.sh: the fastboot half of docs/INSTALL.md section 7 ("Prepare the slots"), board #8.
#   1. vbmeta_a and vbmeta_b: your own stock vbmeta (backup/mine/vbmeta_a.img), flashed with verification off
#   2. dtbo_a and dtbo_b: erased (or flashed with --dtbo FILE)
#   3. the active slot: b (as tools/flash-all leaves it), or --slot a, or --slot none
# Slot B's firmware copy (tools/sync-slot-b.sh) runs on the phone under Android and is not part of this script.
#
# DRY RUN BY DEFAULT: it checks the phone and prints the plan. Nothing is written without --run.
# Every fastboot and adb command is printed ("+ ...") before it runs; in a dry run the writes are printed as "would run".
#
# Safety: exactly one phone; it must be a OnePlus 10T (Android: ro.board.platform taro, ro.product.model CPH2417;
# fastboot: product taro, the same serial, the bootloader's own fastboot (not fastbootd), unlocked). The model is only
# readable from Android, so start with the phone booted and USB debugging on; a phone that is already in fastboot
# needs --model with the number from Settings > About device. Only vbmeta_a/b and dtbo_a/b are ever written.
#
# Linux, or Windows through WSL with the phone attached by usbipd (docs/INSTALL.md section 1, "Using Windows (WSL)"). Needs adb and fastboot.
#
# usage: tools/prepare-slots.sh --vbmeta backup/mine/vbmeta_a.img [--run] [--dtbo erase|FILE] [--slot b|a|none]
#                               [--model CPH2417] [--accept-other-model] [--serial SERIAL]
set -u

FASTBOOT=${FASTBOOT:-fastboot}
ADB=${ADB:-adb}
WAIT=${PREPARE_SLOTS_WAIT:-180}       # seconds to wait for fastboot after adb reboot bootloader
MODELS="CPH2417"                      # the only model ever run (docs/INSTALL.md section 1)
OTHER_MODELS="CPH2413 CPH2415"        # other 10T models: refused without --accept-other-model

RUN=0 VBMETA="" DTBO=erase SLOT=b MODEL="" OTHER=0 SER=""
die() { echo "prepare-slots: $*" >&2; exit 2; }
usage() { sed -n '3,20p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-2}"; }

while [ $# -gt 0 ]; do
  case $1 in
    --run) RUN=1 ;;
    --vbmeta) [ $# -ge 2 ] || usage; VBMETA=$2; shift ;;
    --dtbo) [ $# -ge 2 ] || usage; DTBO=$2; shift ;;
    --slot) [ $# -ge 2 ] || usage; SLOT=$2; shift ;;
    --model) [ $# -ge 2 ] || usage; MODEL=$2; shift ;;
    --accept-other-model) OTHER=1 ;;
    --serial) [ $# -ge 2 ] || usage; SER=$2; shift ;;
    -h|--help) usage 0 ;;
    *) echo "prepare-slots: unknown argument: $1" >&2; usage ;;
  esac
  shift
done

case $SLOT in a|b|none) ;; *) die "--slot must be a, b or none" ;; esac

# ---- the images, checked before anything else ----
[ -n "$VBMETA" ] || die "--vbmeta FILE is required: your own stock vbmeta from the backup (section 5), e.g. backup/mine/vbmeta_a.img"
[ -f "$VBMETA" ] || die "vbmeta image not found: $VBMETA"
magic() { head -c 4 "$1" | od -An -tx1 | tr -d ' \n'; }
[ "$(magic "$VBMETA")" = 41564230 ] || die "$VBMETA is not a vbmeta image (no AVB0 header)"
if [ "$DTBO" != erase ]; then
  [ -f "$DTBO" ] || die "dtbo image not found: $DTBO (or use --dtbo erase)"
  [ "$(magic "$DTBO")" = d7b7ab1e ] || die "$DTBO is not a dtbo image (no DTBO header)"
fi
command -v "$FASTBOOT" >/dev/null 2>&1 || die "fastboot not found (Debian/Ubuntu: sudo apt install fastboot)"

show() { echo "+ $*"; }                                    # every command, printed before it runs
fb() { show "$FASTBOOT" "$@"; "$FASTBOOT" "$@"; }
getvar() { # getvar NAME: the value, from "NAME: v" or "(bootloader) NAME: v" on stderr
  show "$FASTBOOT" -s "$SER" getvar "$1" >&2
  "$FASTBOOT" -s "$SER" getvar "$1" 2>&1 | sed 's/^(bootloader) //' | awk -v k="$1:" '$1==k {print $2; exit}'
}
write() { # a write: run with --run, else only shown
  if [ "$RUN" = 1 ]; then
    fb -s "$SER" "$@" || { echo "prepare-slots: failed: fastboot $*; stopping (nothing after this step was run)" >&2; exit 1; }
  else
    echo "would run: $FASTBOOT -s $SER $*"
  fi
}
fastboot_serials() { "$FASTBOOT" devices 2>/dev/null | awk '$2=="fastboot" && $1 !~ /^emulator-/ {print $1}'; }
adb_serials() { command -v "$ADB" >/dev/null 2>&1 || return 0; "$ADB" devices 2>/dev/null | awk 'NR>1 && $2=="device" && $1 !~ /^emulator-/ {print $1}'; }
count() { [ -z "$1" ] && echo 0 || printf '%s\n' "$1" | wc -l | tr -d ' '; }

check_model() {
  local m
  for m in $MODELS; do [ "$1" = "$m" ] && return 0; done
  for m in $OTHER_MODELS; do
    if [ "$1" = "$m" ]; then
      [ "$OTHER" = 1 ] && { echo "prepare-slots: $1 is a 10T model that has never run Weirdfish (--accept-other-model)"; return 0; }
      die "$1 has never run Weirdfish; only the $MODELS is tested. Read docs/INSTALL.md section 1, then add --accept-other-model"
    fi
  done
  die "model '$1' is not a OnePlus 10T ($MODELS, or $OTHER_MODELS); not touching it"
}

# ---- find exactly one phone ----
fbs=$(fastboot_serials)
adbs=$(adb_serials)
nf=$(count "$fbs") na=$(count "$adbs")
[ $((nf + na)) -gt 0 ] || die "no phone in fastboot or adb. Connect it (WSL: usbipd attach --wsl --busid <id>, docs/INSTALL.md section 1, 'Using Windows (WSL)')"
[ $((nf + na)) -eq 1 ] || die "$((nf + na)) devices connected ($(printf '%s\n%s\n' "$fbs" "$adbs" | tr -s '\n' ' ')); connect only the phone you are preparing"

if [ "$na" = 1 ]; then
  SER=${SER:-$adbs}
  [ "$adbs" = "$SER" ] || die "the phone in adb is $adbs, not --serial $SER"
  show "$ADB" -s "$SER" shell getprop ro.board.platform
  plat=$("$ADB" -s "$SER" shell getprop ro.board.platform 2>/dev/null | tr -d '\r')
  show "$ADB" -s "$SER" shell getprop ro.product.model
  amodel=$("$ADB" -s "$SER" shell getprop ro.product.model 2>/dev/null | tr -d '\r')
  [ "$plat" = taro ] || die "$SER reports platform '$plat', not taro: not a OnePlus 10T"
  [ -z "$MODEL" ] || [ "$MODEL" = "$amodel" ] || die "--model $MODEL, but the phone reports $amodel"
  MODEL=$amodel
  check_model "$MODEL"
  echo "phone: $SER, $MODEL (from Android)"
  if [ "$RUN" = 0 ]; then
    echo "would run: $ADB -s $SER reboot bootloader"
    echo "dry run: the fastboot checks (product, unlocked, bootloader fastboot) run once the phone is in fastboot."
    echo "would run: $FASTBOOT -s $SER --disable-verification flash vbmeta_a $VBMETA"
    echo "would run: $FASTBOOT -s $SER --disable-verification flash vbmeta_b $VBMETA"
    if [ "$DTBO" = erase ]; then echo "would run: $FASTBOOT -s $SER erase dtbo_a"; echo "would run: $FASTBOOT -s $SER erase dtbo_b"
    else echo "would run: $FASTBOOT -s $SER flash dtbo_a $DTBO"; echo "would run: $FASTBOOT -s $SER flash dtbo_b $DTBO"; fi
    [ "$SLOT" = none ] || echo "would run: $FASTBOOT -s $SER --set-active=$SLOT"
    echo "dry run: nothing was written. Add --run to do it."
    exit 0
  fi
  show "$ADB" -s "$SER" reboot bootloader
  "$ADB" -s "$SER" reboot bootloader || die "adb reboot bootloader failed"
  i=0
  until fastboot_serials | grep -qx "$SER"; do
    i=$((i + 2)); [ "$i" -le "$WAIT" ] || die "$SER did not show up in fastboot within ${WAIT}s (WSL: attach it again with usbipd; it detaches on reboot)"
    sleep 2
  done
else
  SER=${SER:-$fbs}
  [ "$fbs" = "$SER" ] || die "the phone in fastboot is $fbs, not --serial $SER"
  [ -n "$MODEL" ] || die "the phone is already in fastboot, where its model cannot be read. Boot Android and run this again, or add --model with the number in Settings > About device"
  check_model "$MODEL"
  echo "phone: $SER, $MODEL (as given with --model)"
fi

# ---- fastboot checks (reads only) ----
prod=$(getvar product); sn=$(getvar serialno); us=$(getvar is-userspace); un=$(getvar unlocked); cur=$(getvar current-slot)
[ "$prod" = taro ] || die "fastboot reports product '$prod', not taro: not a OnePlus 10T"
[ "$sn" = "$SER" ] || die "fastboot reports serial '$sn', not $SER"
[ "$us" = no ] || die "this is fastbootd (is-userspace: $us), not the bootloader's fastboot. Run: $FASTBOOT reboot bootloader. If that does not help, the slot has a newer bootloader (docs/INSTALL.md section 7)"
[ "$un" = yes ] || die "the bootloader is locked (unlocked: $un); unlock it first (docs/INSTALL.md section 4)"
echo "fastboot: product taro, bootloader fastboot, unlocked, current slot ${cur:-unknown}"

# ---- the writes: only these four partitions and the slot switch ----
write --disable-verification flash vbmeta_a "$VBMETA"
write --disable-verification flash vbmeta_b "$VBMETA"
if [ "$DTBO" = erase ]; then write erase dtbo_a; write erase dtbo_b
else write flash dtbo_a "$DTBO"; write flash dtbo_b "$DTBO"; fi
[ "$SLOT" = none ] || write "--set-active=$SLOT"

if [ "$RUN" = 1 ]; then
  what=erased; [ "$DTBO" = erase ] || what=flashed
  act=""; [ "$SLOT" = none ] || act=", active slot $SLOT"
  echo "done: vbmeta verification off and dtbo $what on both slots$act. The phone stays in fastboot for tools/flash-all."
else
  echo "dry run: nothing was written. Add --run to do it."
fi
