# Recipes

Short, copy-paste tasks. Commands assume you are in `~/phone` as the phone user with the agent
environment (docs/SOFTWARE.md). `$PHONE_API` is `http://127.0.0.1:7777`. Define a helper if
you post a lot:

```sh
post() { curl -s -X POST "$PHONE_API$1" -H 'content-type: application/json' -d "$2"; echo; }
```

## Add an app
```sh
cp -r apps/notes apps/timer
$EDITOR apps/timer/manifest.json apps/timer/index.html   # or write them directly
curl -s $PHONE_API/api/apps | jq '.[].id'                # the new id is listed
git add -A && git commit -m "Add timer app"
```
Then open it and screenshot (below). More in docs/APPS.md.

## Add a theme, switch theme
```sh
cp theme/themes/graphite.css theme/themes/dusk.css      # edit variables and the header comment
# add an entry with a terminal palette to theme/themes/index.json (schema in docs/THEMES.md)
python3 -m json.tool theme/themes/index.json > /dev/null && echo json ok
post /api/appearance '{"theme":"dusk"}'
```
Change only the accent: `post /api/appearance '{"accent":"#FF8A3D"}'`. Text size:
`post /api/appearance '{"text":1.15}'`. Display size: `{"display":"large"}`.

## Change the wallpaper
The wallpaper is the `--wallpaper` variable of the active theme. Put the image in
`theme/wallpapers/`, then in the theme file you use (`theme/themes/<id>.css`):
```css
--wallpaper: url(/theme/wallpapers/dusk.jpg) center / cover, linear-gradient(var(--bg), var(--bg));
```
Re-apply the theme so `theme.css` is regenerated: `post /api/appearance '{"theme":"<id>"}'`.
Editing `theme.css` directly is overwritten on the next theme change.

## Add a Hyprland keybind or window rule
Config is Lua (`hypr/hyprland.lua`, Hyprland 0.56). Existing examples in that file:
```lua
hl.bind("XF86PowerOff", hl.dsp.exec_cmd(phone .. "/bin/power-key"), { locked = true })
hl.window_rule({ name = "home-screen", match = { class = "phone.shell" }, workspace = "1 silent" })
```
Add your own next to them, for example a launcher bind (key string format is UNVERIFIED,
test it live first):
```lua
hl.bind("SUPER + T", hl.dsp.exec_cmd("foot"))
```
- Try it without touching the file: `hyprctl eval 'hl.bind("SUPER + T", hl.dsp.exec_cmd("foot"))'`.
  The server itself uses `hyprctl eval "hl.config({ ... })"` for live config changes.
- Persist it: edit the file, then `hyprctl reload`. A reload re-applies the monitor, which
  clears a rotation transform until the next rotation event. Check for errors with
  `hyprctl configerrors` (UNVERIFIED for the Lua config).
- From the command line, `hyprctl dispatch` takes a Lua expression with the Lua config
  (`hyprctl dispatch 'hl.dsp.focus({ workspace = 1 })'`); the classic `hyprctl dispatch
  workspace 1` fails. Use `~/phone/bin/hypr`, which maps the classic verbs: `hypr home`,
  `hypr workspace e+1`, `hypr exec foot`, `hypr dpms off`, `hypr focuswindow 0x...`,
  `hypr closewindow 0x...`.
- Window rules sit under the `home-screen` rule in the file and go through a small `rule()`
  helper that catches errors. Floating windows are centered and capped by the `floating-fit`
  rule; to size one app differently add a rule with `match = { class = "^myapp$" }`.
- Do not remove the `home-screen` rule or the power key bind.

## Check the browser on the phone
The Browser tile opens the default browser (our Chromium phone browser, id `phone`, docs/BROWSER.md). Switch with
`post /api/browser '{"id":"chromium"}'` (or `phone` to go back). Then `timeout 10 grim /tmp/s.png`. The page and toolbar must fit the
360 px wide screen (at "Large").

## Set brightness
```sh
post /api/brightness '{"value":40}'      # 1..100, never 0; GET /api/brightness reads it
```
Percent here is of the panel's normal maximum, raw level 3515. Levels above it are the panel's high
brightness range (sunlight only, autobright decides), so do not use `brightnessctl set N%` (that is a
percent of max_brightness, which can be 4095). For a raw level: `brightnessctl -c backlight set 1758`.

## Connect Wi-Fi
```sh
nmcli dev wifi list
nmcli dev wifi connect "MyNetwork" password "secret"
nmcli -t -f ACTIVE,SSID,SIGNAL dev wifi list --rescan no | grep '^yes'
```
Or `post /api/wifi/connect '{"ssid":"MyNetwork","password":"secret"}'`. Do not echo the
password into files or commit messages.

## Pair Bluetooth
```sh
bluetoothctl power on
bluetoothctl --timeout 8 scan on
bluetoothctl devices
post /api/bluetooth/connect '{"mac":"AA:BB:CC:DD:EE:FF"}'   # pairs, trusts, connects
```
The route pairs through `shell/btpair.py`, which registers a KeyboardDisplay pairing agent for that one device while
it pairs (`bluetoothctl --agent` registers none when run with a command, so a plain `bluetoothctl pair` has nobody to
answer). A device that shows a number or wants a code needs the owner: Settings > Bluetooth shows the sheet, and
`GET /api/bluetooth` carries the step in `pairing` (answer with `POST /api/bluetooth/pair/answer`, docs/API.md). By
hand, `python3 ~/phone/shell/btpair.py AA:BB:CC:DD:EE:FF` prints its events as JSON lines and reads `yes`, `no`,
`code 0000` or `cancel` on stdin.

## Play a sound and record audio
Audio is in bring-up: keep it quiet, short, and stop on any buzzing.
```sh
wpctl status                                  # sinks and sources
wpctl set-volume @DEFAULT_AUDIO_SINK@ 0.3     # software volume, 30 percent
python3 - <<'PY'
import wave, struct, math
w = wave.open("/tmp/beep.wav", "wb"); w.setnchannels(2); w.setsampwidth(2); w.setframerate(48000)
for i in range(24000):
    v = int(3000 * math.sin(2 * math.pi * 440 * i / 48000))   # low level on purpose
    w.writeframes(struct.pack("<hh", v, v))
w.close()
PY
pw-play /tmp/beep.wav
timeout 4 pw-record /tmp/rec.wav && ls -l /tmp/rec.wav       # microphone
```
`pw-play` and `pw-record` ship with PipeWire (UNVERIFIED for the installed package).

## Read the battery
```sh
cat /sys/class/power_supply/qcom-battmgr-bat/{capacity,status}
curl -s $PHONE_API/api/battery | jq     # capacity, temp (C), voltage (V), current (mA), usb.online
upower -d
```

## Read the accelerometer and compass
```sh
timeout 10 monitor-sensor
```
Prints orientation changes (and other sensors the proxy exposes) for 10 s; tilt the phone.
Sensors need `hexagonrpcd-sdsp` and `iio-sensor-proxy` running (docs/TROUBLESHOOTING.md).
In code, use D-Bus `net.hadess.SensorProxy` on the system bus (`rotate.py` is a working example).

## Get a GPS position
```sh
sudo phone-modem start                      # the modem is off by default (~15 s to boot)
phone-gnss --once --timeout 600 | jq -c 'select(.type == "fix")'
sudo phone-modem stop                       # when done: parks it in low-power mode (never shut it down, docs/POWER.md)
```
Needs a view of the sky. `phone-gnss` without `--once` streams fixes every second; watch
`{"type":"sv"}` lines to see satellites being found.

## Read an NFC tag
```sh
sudo phone-nfc poll 30                      # prints {"type":"tag","uid":"..."} per tag
```
Hold the tag flat against the upper back of the phone. The controller powers down again
when `poll` ends.

## Send a notification
Every notification goes through `phone-notifyd` (docs/SHELL.md): heads-up banner over any app,
then the notification center (pull down from the top edge, left or middle). Three equal ways in:
```sh
notify-send -a Backup "Backup finished" "12 files copied"            # libnotify, plain D-Bus
~/phone/bin/notify -a Backup "Backup finished" "12 files copied"      # same, more options
post /api/notifications/send '{"app":"Backup","title":"Backup finished","body":"12 files copied"}'
```
With buttons, a tap target and a wait for the answer (the CLI prints `action:KEY`, `reply:TEXT` or `closed:REASON`):
```sh
id=$(~/phone/bin/notify -a Deploy -u critical -A default=Open -A retry=Retry -A skip=Skip "Deploy failed" "Exit code 2")
~/phone/bin/notify -a Deploy -w 120 -A yes=Yes -A no=No "Restart the server?"   # blocks, prints action:yes
~/phone/bin/notify -a Build --progress 40 -r "$id" "Building" "40%"              # update in place (-r ID)
~/phone/bin/notify -a Chat --reply "Message" "Anna" "Are you free tonight?"     # reply box in the center
~/phone/bin/notify -a Agent --navigate settings:wifi "Wi-Fi changed" "Tap to review"
```
Over HTTP the same things are `actions`, `progress`, `replaces`, `reply`, `navigate` (docs/API.md).
Urgency `low` skips the banner, `critical` ignores Do Not Disturb and stays on screen until
dismissed. Tell the owner about finished work, not about every step. From a context without the
session environment, set `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus` first.
Or put the message in your turn's final answer, which the owner sees in the session card.

## Read, dismiss and clear notifications
```sh
~/phone/bin/notify list                 # id, flags (! critical, * unread, m muted), age, app, text
~/phone/bin/notify list --history --json | jq '.[0:5]'
curl -s $PHONE_API/api/notifications | jq '.items[] | {id, app, summary}'
curl -s $PHONE_API/api/notifications/history | jq '.history | length'
~/phone/bin/notify dismiss 12 ; ~/phone/bin/notify clear ; ~/phone/bin/notify dnd on
~/phone/bin/notify action 12 retry      # press a button as the owner would
```
History keeps the last 200 closed notifications in `~/.local/share/phone/notifications.json`.

## Read and change an app's notification settings
```sh
curl -s $PHONE_API/api/notifications/apps | jq '.[] | {appId, allow, banner, haptic, lockscreen}'
post /api/notifications/app '{"appId":"backup","banner":false,"haptic":false}'   # silent: shade only
post /api/notifications/app '{"appId":"backup","allow":false}'                      # drop everything from it
~/phone/bin/notify apps ; ~/phone/bin/notify app backup haptic=on lockscreen=off
~/phone/bin/notify snooze 12 60                                                    # snooze id 12 for an hour
```
The settings are the ones the owner edits from the shade (long press a card) and in Settings > Notifications.

## Open a tray for the owner
```sh
post /api/tray '{"which":"controls"}'       # notifications | controls | close
```

## Play a haptic

```sh
curl -s -X POST $PHONE_API/api/haptic -H 'content-type: application/json' -d '{"pattern":"success"}'
echo success | socat - UNIX-CONNECT:$XDG_RUNTIME_DIR/phone-haptics.sock   # or any unix socket client
```
Patterns: tick, tap, click, press, thud, success, warning, error, notify. Add `"test":true` to play
even when haptics are off. Intensity and keyboard vibration: `GET/POST /api/haptics`.

## Run something on a schedule (systemd user timer)
```sh
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/backup-notes.service <<'EOF2'
[Unit]
Description=Copy notes somewhere safe
[Service]
Type=oneshot
ExecStart=%h/phone/bin/backup-notes
EOF2
cat > ~/.config/systemd/user/backup-notes.timer <<'EOF2'
[Unit]
Description=Daily notes backup
[Timer]
OnCalendar=daily
Persistent=true
[Install]
WantedBy=timers.target
EOF2
systemctl --user daemon-reload
systemctl --user enable --now backup-notes.timer
systemctl --user list-timers
```
Keep the script under `~/phone/bin/` and commit it. For a one-off delay:
`systemd-run --user --on-active=30m <command>`.

## Set an alarm or a timer for the owner
Alarms ring from `phone-alarmd` (a system unit), also with the screen off or the phone asleep:
sound at the alarm volume, vibration, a banner with Snooze and Stop, the Clock app's ringing
screen. The power and volume keys snooze an alarm and stop a timer. Use these routes instead of
`sleep` or a user timer when the owner should hear it:
```sh
post /api/alarms '{"time":"07:00","days":[1,2,3,4,5],"label":"Work"}'   # weekdays; no days = once
post /api/alarms/timer '{"seconds":600,"label":"Pasta"}'
curl -s $PHONE_API/api/alarms | jq '.alarms, .timers, .next'            # what is set, what rings next
post /api/alarms/stop '{}'                                               # silence what rings now
post /api/navigate '{"view":"app","app":"clock"}'                        # show the Clock app
```
`days` are 0 = Sunday to 6 = Saturday, `time` is 24 h. Sound, volume (capped at 80% for the
speaker), snooze length and vibration: `POST /api/alarms/settings` or Settings > Alarms. Check the
daemon: `systemctl status phone-alarmd`, `journalctl -u phone-alarmd`. Never set the system
volume above 80% to make an alarm louder.

## Quiet hours, night light, battery use
```sh
post /api/notifications/schedule '{"on":true,"start":"22:30","end":"07:00"}'   # Do Not Disturb every night
post /api/nightlight '{"on":true,"temp":3800}'                                # warm screen now (2500 to 6000 K)
post /api/nightlight '{"schedule":true,"start":"21:00","end":"07:00"}'        # and every evening
curl -s $PHONE_API/api/battery/usage | jq '.items[:5]'                         # top CPU users since unplugged
```
Night light is `hyprsunset` (Hyprland's color matrix, done in the display hardware); with it off
nothing runs. Battery use counts CPU time per app cgroup, not screen or radio power, and apps
closed since the charger was removed are missing.

## Record the screen
```sh
~/phone/bin/screenrec start        # prints the file, ~/Videos/Recording_<time>.mp4
~/phone/bin/screenrec stop         # finishes the file, the owner gets "Screen recording saved"
~/phone/bin/screenrec status       # "<start epoch> <file>" or "off"
```
Or the Screen recording tile in the control center. Software H.264 (there is no usable hardware
encoder), 720 px wide, 30 fps, no sound. Never point a recorder or ffmpeg at `/dev/video*`: those
are the camera's nodes.

## Check for updates, storage, default apps
```sh
post /api/updates/check '{}' | jq '.updates | length'   # pending updates (needs the network)
curl -s $PHONE_API/api/storage | jq '{free, categories}'  # last measurement; POST /api/storage/refresh to measure
curl -s $PHONE_API/api/defaults | jq '.kinds[] | {id, current}'
post /api/defaults '{"kind":"video","app":"org.gnome.Showtime"}'
```
Installing updates is the owner's choice (Settings > Software update): do not run
`/api/updates/install` unless asked. It takes a snapper snapshot first and never reboots.

## Make a background user service
```sh
cat > ~/.config/systemd/user/mything.service <<'EOF2'
[Unit]
Description=My thing
After=phone-server.service
[Service]
ExecStart=/usr/bin/python3 %h/phone/services/mything/main.py
Restart=on-failure
RestartSec=5
[Install]
WantedBy=graphical-session.target
EOF2
systemctl --user daemon-reload
systemctl --user enable --now mything.service
journalctl --user -u mything -n 20 --no-pager
```
Copy the `phone-*.service` files in `systemd/` for the pattern. Keep the unit file in the
repo and symlink it (`ln -s ~/phone/systemd/mything.service ~/.config/systemd/user/`) if the
owner should see it in git. Avoid the `phone-` prefix, it belongs to the shell's own units.

## Take and inspect a screenshot of your work
```sh
timeout 10 grim /tmp/s.png            # whole screen, full resolution (1080x2412); hangs while the screen is off
timeout 10 grim -s 0.5 /tmp/s.png     # half size, cheaper to look at
```
Then open `/tmp/s.png` with your image-reading tool. What you see is whatever is on screen
now: the home screen when workspace 1 is active, an app overlay if one is open, a native
window if one has focus. To show your work first: open it (`post /api/navigate '{"view":"apps"}'`
or launch the app), wait a second, then grim. If `grim` says it cannot connect to a display
(for example from a system service), set the session variables:
```sh
export XDG_RUNTIME_DIR=/run/user/$(id -u)
export WAYLAND_DISPLAY=$(basename $(ls $XDG_RUNTIME_DIR/wayland-[0-9]* | head -1))
export HYPRLAND_INSTANCE_SIGNATURE=$(ls $XDG_RUNTIME_DIR/hypr | head -1)
```
(UNVERIFIED on the phone; the names come from Hyprland's usual layout.) `/tmp` is not snapshotted, so
screenshots do not clutter an undo.

## Take a screenshot like the owner does
Power + volume down saves to `~/Pictures/Screenshots/` and posts a notification. From a shell: `~/phone/bin/screenshot`
(prints the path; one per 2 s). Plain `grim /tmp/s.png` above is still the way to look without a notification.

## Reset a forgotten lock PIN
The PIN is a PAM password of the account `phonepin` (docs/SECURITY.md). Clear it as root:
```sh
sudo phone-pin clear            # no PIN, wrong-try counters reset
```
From the Mac: `port/tools/phone-ssh phone-pin clear`. If the lock screen is stuck on a phone with no working page:
`systemctl --user -M <user>@ stop phone-locker` releases the session lock.

## Open a view for the owner
```sh
post /api/navigate '{"view":"settings","section":"wifi"}'
post /api/navigate '{"view":"apps"}'
```
Views: `home, apps, settings, transcript, switcher, lock`. Settings sections: `agents`, `wifi`,
`appearance`, `security`, `history`. It also switches to workspace 1 first.

## Check what changed and how the owner undoes it
```sh
git -C ~/phone status --short && git -C ~/phone log --oneline -5
git -C ~/phone diff HEAD~1 --stat
curl -s $PHONE_API/api/changes | jq '.turns[-1]'    # latest turn: pre/post snapshot numbers, change counts
```
Tell the owner in one line what changed. They undo it from the session card ("Undo" on the
changes line), the Agents app's More menu ("Undo last change") or Settings > History. For your own repo
changes, `git revert <commit>` works. Details in docs/SYSTEM.md.

## Look at your app, and tap it like the owner would
```sh
curl -s -X POST $PHONE_API/api/navigate -H 'Content-Type: application/json' -d '{"view":"app","app":"clock"}'
sleep 1; timeout 10 grim /tmp/s.png   # then look at /tmp/s.png
H=(-H @$XDG_RUNTIME_DIR/phone-api-header -H 'Content-Type: application/json')
curl -s "${H[@]}" -X POST $PHONE_API/api/agent-use/act -d '{"action":"tap","text":"Start"}'           # or "x","y" in panel pixels
curl -s "${H[@]}" -X POST $PHONE_API/api/agent-use/act -d '{"action":"swipe","x1":540,"y1":2000,"x2":540,"y2":800}'
```
Taps, long presses and swipes go through the phone tools (`tap`, `swipe`, `scroll` for MCP agents; the
`/api/agent-use/act` route otherwise, docs/AGENT-USE.md): they reach apps and the shell like a finger, the owner sees
a cursor and can Stop. Use them to check buttons and gestures, not just looks. `phone-touch` is for the desk-side test
tools only since 2026-11-05: it refuses (exit 77) unless the caller holds the desk's phone-lock lease, so do not use it.

If your model cannot read images, read the screen as text instead:
```sh
curl -s $PHONE_API/api/ui-text | jq -c '.items[] | {role, text, x, y, w, h}'
```
Tap an element at the center of its box: `{"action":"tap","x":X,"y":Y}` with X = x + w/2 and Y = y + h/2.
