#!/bin/sh
# switch.sh osk|squeekboard|login|which: choose the on-screen keyboard (on the phone, as the phone user).
#   osk / squeekboard  switch now and remember the choice for the next login
#   login              start the remembered keyboard (hypr/hyprland.lua runs this at session start)
#   which              print the remembered choice
# Both keyboards offer sm.puri.OSK0, so phone-shell.py drives either one. The choice lives in
# ~/.local/share/phone/keyboard/choice (missing = osk).
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
dir=$HOME/.local/share/phone/keyboard
choice=$(cat "$dir/choice" 2>/dev/null)
[ "$choice" = squeekboard ] || choice=osk
remember() { mkdir -p "$dir" && printf '%s\n' "$1" > "$dir/choice.tmp" && mv "$dir/choice.tmp" "$dir/choice"; }
case "$1" in
  osk)
    remember osk
    pkill -x squeekboard 2>/dev/null
    systemctl --user restart phone-osk ;;
  squeekboard)
    remember squeekboard
    systemctl --user stop phone-osk
    # the user manager has the session's Wayland environment (imported at hyprland.start)
    pgrep -x squeekboard >/dev/null || systemd-run --user --collect --unit=squeekboard-again squeekboard >/dev/null ;;
  login)
    if [ "$choice" = squeekboard ]; then exec squeekboard; fi
    # phone-osk.service waits for the session environment that hyprland.start imports
    exec systemctl --user restart phone-osk ;;
  which) echo "$choice" ;;
  *) echo "usage: switch.sh osk|squeekboard|login|which" >&2; exit 2 ;;
esac
