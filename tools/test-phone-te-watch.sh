#!/bin/sh
# Unit tests for rootfs/overlay/usr/local/bin/phone-te-watch with fake core_irq, connector and phone-screen files
# and a stub for the user-session commands (hyprctl, notify). Never touches the display.
#   sh tools/test-phone-te-watch.sh   (Mac or phone, about 30 s)
HERE=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT=$HERE/rootfs/overlay/usr/local/bin/phone-te-watch
T=$(mktemp -d); trap 'kill $(cat "$T"/ticker.pid 2>/dev/null) 2>/dev/null; rm -rf "$T"' EXIT
# The stub logs each command; "dpms on" starts or not (TE_FIX) a ticker that moves the rd_ptr count.
cat > "$T/as_user" <<'S'
#!/bin/sh
echo "$*" >> "$T/cmds"
case "$*" in *'action = "on"'*)
  if [ "$TE_FIX" = 1 ]; then
    ( i=100; while [ -f "$T/screen" ]; do i=$((i + 1)); echo "IRQ=[12, 2] count:$i cb:dpu_encoder_phys_cmd_te_rd_ptr_irq" > "$T/irq.tmp"; mv "$T/irq.tmp" "$T/irq"; sleep 0.05; done ) &
    echo $! > "$T/ticker.pid"
  fi ;;
esac
S
chmod +x "$T/as_user"
export T PHONE_TE_SCREEN=$T/screen PHONE_TE_IRQ=$T/irq PHONE_TE_DPMS=$T/dpms PHONE_TE_LOG=$T/log PHONE_TE_COUNT=$T/count \
	PHONE_TE_KMSG=$T/kmsg PHONE_TE_AS_USER=$T/as_user PHONE_TE_PERIOD=0.5
pass=0; fail=0
t() { if eval "$2"; then pass=$((pass + 1)); echo "ok   $1"; else fail=$((fail + 1)); echo "FAIL $1"; cat "$T/kmsg" "$T/cmds" 2>/dev/null; fi; }
reset() { rm -f "$T/cmds" "$T/kmsg" "$T/log" "$T/count"; echo On > "$T/dpms"; echo on > "$T/screen"; echo "IRQ=[12, 2] count:15151 cb:dpu_encoder_phys_cmd_te_rd_ptr_irq" > "$T/irq"; }
# run the watcher for N seconds, then turn the screen "off" so it exits
run() { sh "$SCRIPT" & p=$!; sleep "$1"; echo off > "$T/screen"; wait $p; kill "$(cat "$T/ticker.pid" 2>/dev/null)" 2>/dev/null; rm -f "$T/ticker.pid"; }

reset; TE_FIX=1 run 9
t "stall: logged once" "[ \$(grep -c 'TE stalled' '$T/log') = 1 ]"
t "stall: DPMS off then on, as the user" "grep -q 'action = \"off\"' '$T/cmds' && grep -q 'action = \"on\"' '$T/cmds'"
t "stall: recovered and said so" "grep -q 'moving again after the modeset' '$T/kmsg' && grep -q 'recovered by DPMS' '$T/log'"
t "stall: no notification" "! grep -q notify '$T/cmds'"

reset; TE_FIX=0 run 12
t "stall that stays: one modeset only" "[ \$(grep -c 'action = \"on\"' '$T/cmds') = 1 ]"
t "stall that stays: owner notified" "grep -q 'notify' '$T/cmds' && grep -q 'still stalled' '$T/kmsg'"

reset; echo 3 > "$T/count"; TE_FIX=1 run 6
t "boot limit reached: logs, no modeset" "[ ! -e '$T/cmds' ] && grep -q 'not recovering' '$T/kmsg'"

reset; echo "IRQ=[12, 2] count:15151 cb:0x0" > "$T/irq"; TE_FIX=0 run 4
t "no vblank waiter (cb not registered): nothing" "[ ! -e '$T/log' ] && [ ! -e '$T/cmds' ]"

reset; echo Off > "$T/dpms"; TE_FIX=0 run 4
t "connector off while phone-screen says on: nothing" "[ ! -e '$T/log' ] && [ ! -e '$T/cmds' ]"

reset; PHONE_TE_RECOVER=0 TE_FIX=1 run 6
t "PHONE_TE_RECOVER=0: logs only" "grep -q 'TE stalled' '$T/log' && [ ! -e '$T/cmds' ]"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
