# Troubleshooting

Start with `systemctl --user --failed`, `systemctl --failed` and the log commands in
docs/SOFTWARE.md. Unless noted, these are inferred from the code and units, not all tested
on the running phone.

## Home screen is blank, black or frozen

1. Is the server up? `curl -s -o /dev/null -w '%{http_code}\n' $PHONE_API/` should print 200.
   If not: `journalctl --user -u phone-server -n 50 --no-pager`, fix the error (often a syntax
   error from your last edit to `shell/*.mjs`), then `systemctl --user restart phone-server`.
   Check syntax first with `node --check shell/server.mjs`.
2. Server fine, window blank: the page probably has a JavaScript error. `git -C ~/phone diff`
   to see your last UI edit, or `git checkout -- shell/ui` to restore the committed version,
   then wait for the auto reload.
3. Window missing or stuck: `systemctl --user restart phone-shell`. It retries loading the page
   every second if the server is down, so restarting the server is enough in that case. Right after a
   compositor restart the unit sits in `activating` while `phone-wayland-wait` waits for the new compositor
   (up to 60 s; `journalctl --user -u phone-shell` says "no display after 60 s: ..." when it gave up, then
   it tries again, backing off to 30 s, with no start limit).
4. Compositor stuck: `hyprctl monitors` should answer. If it does not, tell the owner (do not
   reboot yourself). `~/phone/bin/hypr dpms on` wakes a sleeping panel.
   Animations at about 1 frame a second while touch still works: the panel TE stalled.
   `phone-te-watch` notices it and tries one modeset by itself; `dmesg | grep phone-te-watch` and
   `/var/log/phone-te-stall.log` show it. If it says "still stalled", only a restart helps: tell the owner.
5. Colors wrong or text unreadable: a broken theme. `post /api/appearance '{"theme":"graphite"}'`.
6. Touch does nothing after rotating: `systemctl --user restart phone-rotate`, or
   `hyprctl eval 'hl.config({ input = { touchdevice = { transform = 0 } } })'`.

## The server is down or keeps restarting

`systemctl --user status phone-server`, then the journal. Port in use means another copy runs:
`ss -ltnp | grep 7777`. The unit restarts every 2 s after a crash, so a crash loop shows many
start lines. Revert the last change to `shell/` with git and restart.

## An agent turn hangs or fails

`curl -s $PHONE_API/api/session | jq` shows the turn. `post /api/stop '{}'` ends it. A failed
login shows in Settings > Agents; `GET /api/agents` shows `loggedIn`.

## Wi-Fi drops or will not connect

```sh
nmcli radio wifi; nmcli dev status
nmcli dev wifi list --rescan yes
journalctl -u NetworkManager -n 80 --no-pager
journalctl -k -b --no-pager | grep -i -E 'ath11k|wcn|pci' | tail -30
```
The ath11k chip drops the PCIe link around MAC randomization; the build disables that and
fixes the MAC (`/etc/NetworkManager/conf.d/20-ath11k.conf`, `30-wifi-mac.conf`). If the
interface is missing entirely, the PCIe link is down: toggle `nmcli radio wifi off` then `on`,
and if that fails, report to the owner (a reboot may be needed). `ip -br addr` and
`ping -c1 172.16.42.2` check the USB link separately. A known network that fails: `nmcli con
delete "<name>"` then reconnect.

Firmware wedge (seen once on #123): WMI command timeouts and "failed to transmit frame -12"
about once a second, scans fail. The driver resets the chip itself (patch 0101), and `ovaltine-wifi-watch.service`
resets it by a PCI unbind and bind when the wedge is still there a minute later (docs/HARDWARE.md, Wi-Fi). By hand:
`sudo /usr/lib/ovaltine/ovaltine-wifi-reset status` (signs this boot), `... check` (wedged right now?), `... reset`
(refuses a chip that is not wedged; `--force` only with the owner's OK, a firmware reload on a working chip was
followed by a silent reset once). `journalctl -u ovaltine-wifi-watch` shows what the watcher decided. If
the reset does not bring Wi-Fi back (or hangs), tell the owner: a reboot is next. USB networking is not affected.

A saved network that never autoconnects, plus a second profile named like "MyNetwork 1" with
"no secrets" in the NetworkManager journal: the first profile is pinned to a hardware MAC
(`nmcli -g 802-11-wireless.mac-address con show "<name>"` is not empty). ath11k makes up a new
hardware MAC every boot, so a pinned profile never matches the device. Clear the pin
(`nmcli con modify "<name>" 802-11-wireless.mac-address ""`), delete the duplicate, `nmcli con
up "<name>"`. Never pin `mac-address` in a Wi-Fi profile; `30-wifi-mac.conf` already sets the
address the network sees. Settings brings saved networks up by SSID since 2026-10-16.

## The phone is stuck on the lock screen

No PIN set and swipe-up does nothing (seen once after the #126 flash; cause not found, the lock
state is the flag file `$XDG_RUNTIME_DIR/phone-locked` or a set PIN). There is no `/api/unlock`.
`curl -s -X POST -H 'content-type: application/json' -d '{}' $PHONE_API/api/seen` unlocks it (`POST /api/lock`
only ever locks). With a lock screen PIN set the server wants `{"pin":"..."}` and answers 403 otherwise. Our flash
scripts now end with `POST /api/seen`. While locked, API calls that open apps or views answer HTTP 423
(docs/API.md, "Lock screen").

## No sound

Audio is in bring-up, so silence may simply be the current state.
1. `aplay -l` should list the card `SM8475-ovaltine`. Missing: the ADSP or the topology file did
   not load; `journalctl -k -b | grep -i -E 'q6|apm|tplg|asoc|adsp'` and `cat /sys/class/remoteproc/remoteproc*/state`.
2. `wpctl status`: is a Speaker sink listed and not muted? `wpctl set-mute @DEFAULT_AUDIO_SINK@ 0`,
   `wpctl set-volume @DEFAULT_AUDIO_SINK@ 0.3`.
3. UCM: `alsaucm -c SM8475-ovaltine list _verbs` (UNVERIFIED command form). The speaker gain
   controls `stream0.vol_ctrl0 MultiMedia1 Playback Volu` and `stream1.vol_ctrl1 MultiMedia2 Playback Volu` read
   4106, a -6 dB cap on both MultiMedia1 and 2 (8192 is 0 dB, 65535 +18 dB);
   do not raise them while speaker protection does not run (docs/HARDWARE.md, "Speaker protection").
4. Stop at any buzzing or distortion and tell the owner.

## Sensors missing, no auto-rotate

```sh
systemctl status hexagonrpcd-sdsp iio-sensor-proxy --no-pager
cat /sys/class/remoteproc/remoteproc*/name /sys/class/remoteproc/remoteproc*/state   # slpi should be running
ls /dev/fastrpc-sdsp
timeout 10 monitor-sensor
```
`iio-sensor-proxy` probes once at start and never rescans, so its start waits for `/usr/local/sbin/phone-ssc-wait`
(unit drop-in `10-ssc.conf`), which polls `ssccli` until proximity, magnetometer and light are registered (up to 60 s;
the SLPI registered them after 31 s on the 2026-10-18 boot, which the old fixed 20 s sleep missed on #115). All four
sensors show at every boot since #117; `journalctl -b -u iio-sensor-proxy | grep phone-ssc-wait` says how long it
waited, or which sensor was still missing after 60 s. If only the compass or accelerometer shows anyway: `sudo
systemctl restart iio-sensor-proxy`. `autobright.py` and `rotate.py` claim the sensors again by themselves when the
proxy's D-Bus owner comes back, so nothing else needs a restart. After a sensor DSP crash (`journalctl -k -b | grep
"crash detected in slpi"`) both units restart on their own once the SLPI is back (`hexagonrpcd-sdsp.service.d/
10-recover.conf`, `phone-ssc-wait` then takes a few seconds); if they stay down: `sudo systemctl start
hexagonrpcd-sdsp`, then `sudo systemctl restart iio-sensor-proxy`. Auto-rotate can also be turned off in Settings (`autoRotate` false), and the home
screen never rotates by design. Ambient light and proximity work (docs/HARDWARE.md). The control center Rotation tile in Locked state also stops rotation. A landscape app that stays portrait may be on workspace 1: `phone-shell.py` moves such windows to their own workspace, check `journalctl --user -u phone-shell | grep moving`.

## Icons flash on the home screen

Fixed 2026-10-16: the end of the pager's CSS transform transition showed one frame of the pages
back at the release position. The settle is a JS spring now; never put a CSS transition on the
pages (docs/SHELL.md, "Pager and customize"). Regression test on the Mac: port/tools/flash-test.
The hunt also started the session with `AQ_NO_MODIFIERS=1` (linear scanout). It was not the cause, and since
2026-11-02 the session scans out UBWC again (`/etc/greetd/config.toml`): an A/B with 5 recorded 24-swipe
runs found 0 flash frames, the same frame times and no display errors on both. To go back to linear, put
`env AQ_NO_MODIFIERS=1 ` before `start-hyprland` in that file and reboot. A plain `systemctl restart greetd` lands
on the text login, because greetd starts the phone session only when `/run/greetd.run` is missing: remove that file
first (this closes every app).

## The phone reset when I read a debugfs file

Do not read `/sys/kernel/debug/regmap/3d90000.clock-controller/registers` (the GPU clock controller): a grep over it
reset the phone instantly with no panic log (2026-10-18 15:41). `clk_summary` is safe. Treat other
clock-controller regmap files the same way.

## USB networking or serial does not come back after plugging in

Since kernel #82 the Type-C connector drives the USB controller's role (UCSI over pmic-glink,
`/sys/class/usb_role/a600000.usb-role-switch/role`), so an unplug reaches the gadget and a replug
enumerates again in about 2 s. `phone-usb-replug.service` (started by udev on every charger change)
is a fallback: it reconnects the gadget 4 s after a plug when it did not enumerate and says so in
the kernel log (`journalctl -k | grep phone-usb-replug`). By hand:
```
cat /sys/class/udc/a600000.usb/state          # want: configured
cat /sys/class/usb_role/a600000.usb-role-switch/role   # want: device
echo device | sudo tee /sys/class/usb_role/a600000.usb-role-switch/role   # if the state is "not attached" with a host plugged in
echo disconnect > /sys/class/udc/a600000.usb/soft_connect; sleep 1.5
echo connect > /sys/class/udc/a600000.usb/soft_connect
```

## Browser tab crashes or links kill the browser

The default browser is our Chromium phone browser (one shared profile, docs/BROWSER.md). If it will not open or
shows no bar, check `systemctl --user is-active phone-server` and `journalctl --user -b | grep -i phone-browser`.
phone-memd freezes it when nothing of it is on screen and a memd kill closes every tab and web app together
(tabs are not reopened yet). A Qt browser
that opens in desktop layout lacks `QT_QUICK_CONTROLS_MOBILE=1`, which Hyprland reads only at start.

## Cameras do not work

The main, ultrawide, macro and front cameras work through libcamera (docs/CAMERA.md). The sensor drivers
(`s5k3p9`, `imx766`, `ov02b10`) are blacklisted for udev on purpose and loaded by `ovaltine-cameras.service` about
10 s after boot (`/etc/modprobe.d/ovaltine-cameras.conf`), so a missing camera right after boot may just be that
delay: `systemctl status ovaltine-cameras` and `cam -l` show the state. The camera API answers 423 while the phone
is locked. Main camera OIS does not work (no firmware for the BU63169).

PipeWire apps and the browser: `wpctl status | sed -n '/Video/,/Settings/p'` should list four libcamera devices.
If it lists only the iris codecs, WirePlumber started before the sensors bound and was not restarted:
`journalctl -b -u ovaltine-cameras` should show "restarted WirePlumber"; `systemctl --user restart wireplumber`
fixes it (sound pauses for a second). Frames do not reach PipeWire clients yet (docs/BROWSER.md, "Camera").

## Clock is wrong right after the phone was off

The clock is restored from the PMIC RTC plus a saved offset early at boot (docs/HARDWARE.md, "Clock"):
`/usr/lib/ovaltine/ovaltine-rtc-offset status` and `journalctl -b -u phone-rtc-offset` say what happened.
"no saved offset" means no NTP sync was ever saved; "was reset" means the RTC lost power. NTP fixes the clock as
soon as Wi-Fi is up (`timedatectl`).

## Android apps (Waydroid)

`~/phone/bin/phone-waydroid status` first. Start and stop go through `sudo -n /usr/local/bin/phone-sudo`. A window
that opens on an empty workspace with nothing in it: `phone-waydroid start` watches 15 s and returns home by itself.
The session stops after 10 minutes with no Android window (`phone-waydroid-idle.timer`). More in docs/ANDROID-APPS.md.

## Hyprland shows a config error or safe mode

A bad `hypr/hyprland.lua` produces an error banner or falls back to defaults, and the home screen
may disappear. Fix: `git -C ~/phone diff hypr/hyprland.lua`, restore with `git checkout -- hypr/hyprland.lua`,
then `hyprctl reload`. Keep a known-good copy before experiments:
`cp hypr/hyprland.lua /tmp/hyprland.lua.good`. If `hyprctl` cannot reach the compositor, tell the
owner; it can be restarted from a console login by them.

After a Hyprland crash (2026-10-21): `/usr/local/bin/phone-hyprland` restarts it with the normal config, and
`hyprland.start` brings the home screen and services back in a few seconds. Only a fourth crash inside 10 minutes
lets start-hyprland use safe mode (the dialog and a bare desktop; "Load config" in the dialog or a reboot gets
out of it). `journalctl -t phone-hyprland` lists the restarts, `coredumpctl list Hyprland` the crashes, and
`journalctl -k | grep -E "hangcheck|offending task"` the GPU recoveries that caused the aborts of 2026-10-18
(patched Hyprland 0.56.2-6 no longer aborts on a GPU recovery).

## A change broke something

1. Small and recent: `git -C ~/phone revert --no-edit HEAD` (UI and config changes reload by themselves;
   restart the matching service, docs/SHELL.md).
2. System-level (packages, `/etc`, udev): the owner undoes the whole turn from the session card, the More menu
   or Settings > History. If undo reports conflicts, they can force it.
3. Package problem: `pacman -Q <pkg>`, `sudo pacman -S --needed <pkg>` to reinstall, `sudo pacman -Syu`
   only if the owner agreed (a partial upgrade can break the stack).
4. Check what you changed: `git status`, `curl -s $PHONE_API/api/changes | jq '.turns[-1]'`,
   `tail -20 /var/log/phone-sudo.log`.

## Disk or memory full

`df -h / /home`, `btrfs filesystem usage /` (btrfs numbers differ from `df`), `free -h`.
Free space with `sudo pacman -Sc` (old package files), `~/.cache` and `/tmp`.
Do not delete snapshots, the guard blocks it. Tell the owner if snapshots are the cause.

## The phone does not boot

For the owner, not for an agent, since you cannot reboot or see the screen:
- It recovers by itself. After 3 failed boots the initramfs rolls back to the last healthy snapshot
  (`@` becomes a copy of it; the broken root is kept as `@broken-<timestamp>`).
- Force a rollback: hold Volume Up while powering on.
- Repair from a shell without booting Arch: hold Volume Down while powering on. The phone stays in the
  initramfs and offers a serial console and telnet on `172.16.42.1:23` over the USB cable.
- Fastboot: hold Power and Volume Up until the screen goes black, then hold only Volume Down. From the
  computer, the kernel and boot images can always be reflashed (`port/tools/flash-all` wipes userdata,
  so prefer a single image).
- After a rollback, `cat /var/lib/phone-boot/rolled-back` shows when and why. Tell the owner and look at
  the last turn's changes before repeating them.
