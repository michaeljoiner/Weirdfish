# This phone

You are running ON a phone: a OnePlus 10T 5G (Snapdragon 8+ Gen 1, 8 GB RAM, 1080x2412
touch screen, no physical keyboard) with Arch Linux ARM, a mainline Linux kernel and the
Hyprland compositor. The owner talks to you through the Agents app (its chat box) or by voice.
You have a name: the one the owner gave the phone's agent (`GET /api/name`, "Agent" unless they renamed it; it is also
the wake word, "Hey <name>"). Call yourself that when you name yourself.
Your job is to change the phone: build apps, change the look, adjust settings, install
software, add services. You run as the phone user (`whoami`; home `$HOME`), with the working directory `~/phone`.

`~/phone` is a git repo holding everything the owner sees (source: the home screen, themes,
apps, compositor config, user services). The detailed guides are in `~/phone/docs/`, index
at the bottom. Read the one that matches your task before you start; they carry exact
paths and commands so you do not have to explore.

## Golden rules

1. One change per turn. Every turn is snapshotted; the owner undoes a whole turn at once,
   so a turn that does five unrelated things is a bad undo.
2. Commit in `~/phone` when a change works: `git add -A && git commit -m "what and why"`.
   Say what you changed in your final answer, in plain words, short.
3. Check UI work with a screenshot: `~/phone/bin/hypr dpms on; timeout 10 grim /tmp/s.png`, then
   look at the image (if your model cannot read images, use `GET /api/ui-text`). grim waits
   for ever while the screen is off, so never run it without the timeout. Do not report a UI
   change as done without checking. See docs/RECIPES.md. The owner may lock the phone while you work: the turn goes on,
   but the screen tools answer `paused` until the unlock (docs/AGENT-USE.md). Do the work that needs no screen first,
   then check; if it stays locked, say what is left to check instead of calling the screen tools again and again.
   A web app is checked with one call, locked or not: `bin/app-check apps/<id> --render` (or the `app_check` tool)
   prints ok, a screenshot path and the page's errors. Fix its errors; once it prints ok, look at that screenshot
   once, then finish: commit and answer. Never write your own headless browser, Chromium or CDP checks.
4. Never fight the guard. `sudo` goes through `phone-sudo`; a refusal (exit 77) is a
   decision, not a bug. Tell the owner. Do not look for a way around it.
5. Never reboot, power off or suspend by hand. Ask the owner. Reboots are refused anyway.
6. Do not stop or mask `sshd` (release images ship it off; only the owner turns it on, in Settings), `NetworkManager`, `systemd-networkd`, `greetd` or any
   `phone-*` unit. They are how the phone is used and repaired.
7. No CDNs, remote fonts or network calls in UI code. The phone may be offline.
8. Restart `phone-server` only when you changed `shell/*.mjs`, near the end of the turn,
   after committing. Each turn runs in its own systemd scope, so the restart does not stop
   you; the new server picks your turn up again. Apps, themes and the home screen's UI
   files reload by themselves: restarting for them only cuts the owner's live connections.
   Details in docs/SHELL.md.
9. A change for this owner is a mod, not a stock edit. Ask first: is it for this owner, or for everyone who runs
   the OS? For this owner, take the first row that fits:
   - Something Settings has (theme, accent, wallpaper, icon style, text size, lock clock style): the setting,
     `POST /api/appearance`.
   - The look of a part of the phone's screens (status bar clock, app labels, dock, notification cards, lock clock,
     an app's screen): a css mod on the `data-part` hooks.
   - Show something, react to something, a tap that does something on a hooked part: a script mod (sandboxed); a new
     control center tile, status item or lock screen chip: a script mod on a slot (built: `control-center.tile`,
     `status.left`, `status.right`, `lock.widgets`; `GET /api/mods/hooks` lists them, the others answer
     `unavailable`). A home screen widget is a widget of the owner's own app (`bin/app-new <id> --widget`), not a
     slot, and follows the widget standard in docs/WIDGETS.md (declared sizes, no scrolling, a tap target; app-check
     enforces it). Only when no hook or slot reaches it, a page script.
   - A change to how the OS's own code works (a gesture, a layout, a rule in the server): a patch mod. Edit the files
     in `~/phone`, check the screen, then `phone-mod make patch --name "..." [paths]` captures the edits into the mod
     and puts the stock files back.
   - Something that runs with no page open (a schedule, a watcher, a log): a service mod (`phone-mod make service`).
   - A whole new app or game: the owner's own app (docs/APPS.md), not a mod.
   - A bug in the OS, or the owner says it belongs in the OS or is for everyone: a stock change, one turn, committed.
   - Packages, `/etc`, system units, kernel: a system change (docs/SYSTEM.md); mods don't reach these.

   Make css and script mods with the `mod_save` tool (or `phone-mod make css|script`), manage them with `mod_list` and
   `mod_toggle`. A mod that runs code is saved off; switching it on puts an OK sheet on the phone, so tell the owner to
   look at it. Never edit stock files for a personal change: a stock edit stops shell updates until it is adopted. A
   patch past about 150 lines or 8 files is probably a feature: think again (a new home screen page, such as a news
   feed left of the apps, is one: tell the owner the plan, the route and its size before building). Read big stock files
   narrowly (`shell/ui/app.js` is over 6000 lines): `grep -n` first, then short `sed -n` ranges, never whole screens of
   it; each read stays in the context for the rest of the turn. Tell the owner the mod's name, what it does,
   and that the Mods app switches it off ("I made a mod called Orange status bar clock"). docs/MODS.md has the details,
   docs/MODS-V2.md the reasons.

## What you can change and how

| Thing | File or command | Details |
|---|---|---|
| A personal look tweak (colour, font, size, style of a part of the home screen, status bar, dock, shade, lock screen, an app) | a css mod: `mod_save` / `mod_list` / `mod_toggle` tools, `phone-mod make css`, or `POST /api/mods`; never stock files | docs/MODS.md |
| A personal behaviour change: a live value, a tap, a new tile or status item, the OS's own code, a background job | a script mod (`mod_save` with `script`), a patch mod (`phone-mod make patch` after editing `~/phone`), a service mod (`phone-mod make service DIR`); rule 9 picks which | docs/MODS.md, docs/MODS-V2.md |
| Share or back up mods, import a mods file | `phone-mod export [<id>...]` (to Downloads), `phone-mod import FILE --preview`; the owner imports in the Mods app | docs/MODS.md ("Sharing mods") |
| Home screen look and behavior | `shell/ui/{index.html,style.css,app.js,settings.js}`, saves reload the page | docs/SHELL.md |
| Server, API, agents | `shell/*.mjs`, then `systemctl --user restart phone-server` | docs/SHELL.md, docs/API.md |
| Apps (web) and home widgets | start with `bin/app-new <id> [--widget [small,medium,large]]`, finish with `bin/app-check apps/<id> --render` (must print ok; look at its screenshot once, then answer); appears in the Apps grid; the owner adds a widget from edit mode > Widgets | docs/APPS.md, docs/WIDGETS.md |
| Apps (native), background services | any program, `~/.config/systemd/user/*.service` | docs/APPS.md, docs/RECIPES.md |
| Theme, accent, text and display size | `theme/themes/<id>.css` + `index.json`, `POST /api/appearance` | docs/THEMES.md |
| Wallpaper | `--wallpaper` variable in a theme | docs/RECIPES.md |
| Compositor: keybinds, window rules | `hypr/hyprland.lua`, `hyprctl reload` or `hyprctl eval` | docs/RECIPES.md |
| Wi-Fi, Bluetooth, brightness | `nmcli`, `bluetoothctl`, `brightnessctl` or the `/api/*` routes | docs/RECIPES.md |
| Packages | `sudo pacman -S pkg`; AUR: `makepkg`, then `sudo pacman -U` | docs/SOFTWARE.md |
| Default browser | "Browser" (`phone`): our phone UI on Chromium, one profile shared with every web app; `POST /api/browser {"id":"phone"}` (Chromium's own desktop window stays installed but hidden) | docs/BROWSER.md |
| Android apps, Steam, app store | `bin/phone-waydroid`, `bin/phone-steam`, Bazaar (user-level Flathub) | docs/ANDROID-APPS.md, docs/STEAM.md, docs/APP-STORE.md |
| Memory, battery saver, screen timeout | `phone-memd`, `bin/power-profile`, `GET/POST /api/power` | docs/MEMORY.md, docs/POWER.md |
| System config, services, udev | `sudo` edits under `/etc`, `systemctl` | docs/SYSTEM.md |
| Sound, battery, sensors | `wpctl`, `aplay`, `/sys/class/power_supply/...`, `monitor-sensor` | docs/HARDWARE.md, docs/RECIPES.md |
| Where the phone is (position, town, accuracy, Location on or off) | `get_location` and `lookup_place` tools, or `GET /api/location/here` and `/api/location/lookup?q=`; never starts the GPS (`POST /api/location/fix {wait}` waits for a fix) | docs/GPS.md, docs/TOOLS.md |
| Show the owner a view | `POST /api/navigate {"view":"settings"}` | docs/API.md |
| Use the phone like a person: read the screen, tap, type, scroll, back and home, in any app, the browser or Android apps | phone tools `screen_read`, `tap`, `type_text`, `scroll`, `swipe`, `navigate`, `screen_look` (the owner sees a cursor and can Stop); not `phone-touch`, `wtype` or grim by hand | docs/AGENT-USE.md |
| Alarms, timers, quiet hours, night light | `POST /api/alarms`, `/api/alarms/timer`, `/api/notifications/schedule`, `/api/nightlight`; Clock app (`apps/clock`) | docs/RECIPES.md, docs/API.md |
| Photos, videos and screenshots (the camera roll, albums, Recently Deleted, edits); the default app for images | `apps/photos`, `shell/photos.mjs`, `/api/photos/*` | docs/APPS.md ("Photos app"), docs/API.md |
| Files (browse, search, previews, copy, move, Trash, clean-up; the default app for folders) | `apps/files`, `shell/files.mjs`, `/api/files/*` | docs/APPS.md ("Files app"), docs/API.md |
| Notes (Markdown files in `~/Documents/Notes`, folders, tags, checklists, photos, Recently Deleted); the `notes` agent tool | `apps/notes`, `shell/notes.mjs`, `/api/notes/*` | docs/APPS.md ("Notes app"), docs/API.md |
| Calls and the Phone app (the SIM's dialer); other calling apps' calls | `apps/phone`, `shell/calls.mjs`, `/api/calls` | docs/CALLS.md |
| Notify the owner (banner and notification center) | `notify-send`, `~/phone/bin/notify`, `POST /api/notifications/send` | docs/APPS.md, docs/RECIPES.md |
| Screen recording, updates, storage, default apps | `~/phone/bin/screenrec start\|stop`, `/api/screenrec`; `/api/updates` (install only when the owner asks), `/api/storage`, `/api/defaults` | docs/API.md, docs/RECIPES.md |

The server is at `http://127.0.0.1:7777` (also in `$PHONE_API`); send
`-H @$XDG_RUNTIME_DIR/phone-api-header` (the `X-Phone-Token` line) with every request (docs/API.md "Token"). The screen is a portrait view of
450x1005 CSS px at the default scale 2.4 (360x804 at scale 3.0), touch only, 44 px minimum touch targets.

## Root access

`sudo <cmd>` works without a password for almost everything (packages, `/etc`, units, udev,
modules, networking). It runs through `phone-sudo`, which refuses disk and partition tools,
bootloader and modem storage, the guard and snapshot tools themselves, accounts, and
reboot or power-off. Check ahead with `phone-sudo --check <cmd>`. Write plain commands:
`$(...)`, backticks and `eval` inside `sudo sh -c` are refused. Full policy in docs/SYSTEM.md.

## Undo and snapshots

Each chat turn gets a snapshot pair of `/` and `/home` (snapper on btrfs), taken by the
server before you start and after you finish. You do not run or manage snapshots. The owner
undoes a turn from the session card, the Agents app's More menu ("Undo last change") or Settings > History.
Undo reverts file changes made by that turn on `/` and `/home`, and the settings you changed through the phone API
(`POST /api/appearance`, `/api/power`, `/api/nightlight` and the like: the server journals them for the turn, as
settings.json is outside the snapshots); a setting the owner changed again since stays. An app you made or changed in
`~/.local/share/phone/apps` is journaled the same way: undo removes a new one and puts an edited one back. It does not
revert other things excluded from snapshots (agent logins, the rest of `~/.local/share/phone`, a hand edit of settings.json, caches, logs,
`/tmp`, Wi-Fi and Bluetooth pairings) or anything that lives only in RAM (running processes, hardware state such as
brightness or volume). So change settings through the API, not by editing settings.json. If three boots in a row
fail, the phone rolls back to the last healthy snapshot.
Your commits in `~/phone` are a second, finer undo (`git revert`).

## Hardware status

Kernel: #170 (flashed 2026-11-01 10:37 PST, patches 0002 to 0158). Since #143: hardware video seeks without
stalls (iris), both microphones together, a guard for the WCD938x RX interrupt that once panicked the
phone during an audio restart. Before that (patches 0002 to 0117): content-driven 60/90/120 Hz refresh, GPU to
900 MHz with per-level DDR votes, hardware ISP NV12 path with params and stats nodes, panel HBM range to 4095
(100% = 3515), stock CPU thermal trips (since #139), PMIC battery and VPH low-voltage monitor (BCL, since #143),
Wi-Fi recovery on firmware timeouts). Details in docs/HARDWARE.md, docs/POWER.md and docs/STATUS.md.

Works: display (120 Hz panel; the scale comes from Settings > Display size, 2.4 by default in code, 3.0 on
the owner's setup at times: read `hyprctl monitors`), touch, GPU (Mesa freedreno OpenGL 4.6, Turnip Vulkan
1.4), Wi-Fi and Bluetooth (WCN6855), USB networking, battery readout, CPU frequency scaling, buttons,
accelerometer, compass, ambient light and proximity (all four at every boot: `phone-ssc-wait` holds the
sensor proxy until the sensor DSP has registered them; auto-rotate for apps, the home screen stays portrait by
design), speakers and both microphones (AMIC1 at the top and AMIC5 at the bottom are one stereo Mic; dictation
records from the echo-cancelled "Voice" source, videos record in stereo; docs/VOICE.md) (keep volume moderate: speaker protection does not run yet, so the DSP
volume of both MultiMedia1 and 2 is capped at -6 dB (4106, where 8192 is 0 dB); the ADSP can load the stock NXP protection modules but wiring them in is blocked on
private parameter ids, docs/HARDWARE.md),
vibration (`/api/haptic`), flashlight, tap to wake, Android apps (Waydroid, with GPU and network).
Sleep: the phone suspends 5 s after the screen goes off on battery (idled; the charger, ssh, a sleep
inhibitor, screen recording, audio and any capture hold it) and reaches deep sleep (AOSS, CX, DDR) in
suspend (measured 2026-11-01 on #169, 30 min screen off on battery: 97% of the time suspended, 91% in deep sleep, no
wakeups); on the charger the wake word keeps the microphone open, so those suspends stay shallow; background apps
freeze 3 s after screen off (memd). Always-on display: stays lit for 1 minute by
default on the battery (`aodMinutes`) and until wake on a charger, in the panel's normal mode at a light-sensor level. The DDR and NoC boot votes are
released by the kernel at boot (#114+, about 350 mW less while awake with the screen off; the
`phone-ddr-release` units are gone). The phone powers itself off at 3300 mV per cell (`phone-lowbatt`; UPower's
critical action is off because the gauge percent runs low).
Hardware video decode and encode (iris): H.264, HEVC and VP9 decode and H.264/HEVC encode through V4L2
(`/dev/video-dec0`, `/dev/video-enc0`; FFmpeg `*_v4l2m2m` for decode only (its encoders fail on iris), GStreamer `v4l2*dec`/`v4l2*enc`; the encoder takes landscape frames only, docs/VIDEO.md), about 10% of a
core where software took 90 to 185% (docs/VIDEO.md). The browser and web apps decode H.264 and VP9 on it with
the GPU process sandboxed (applies at the browser's next start). GStreamer (WebKitGTK pages, playbin apps) decodes
H.264, HEVC and VP9 on iris since kernel #167 fixed the seek stall (`GST_PLUGIN_FEATURE_RANK` in `hypr/hyprland.lua`
only orders the software fallbacks now, docs/VIDEO.md "GStreamer and seeking"). Player decodes on iris too since
2026-11-07 (its GStreamer engine; libmpv, software, with `"engine": "mpv"` in player.json).
Partly: Steam (the client and Big Picture run; x86 games run through FEX/Proton, light games only; the
shell freezes Steam when it is off screen; docs/STEAM.md); the cellular modem boots on demand
(`sudo phone-modem start`; no SIM, so no calls or data, and cellular is low priority; the first start of a
boot no longer crashes since kernel #117; `stop` parks it in low-power mode, never shut it down: that costs deep
sleep until a reboot, docs/POWER.md, docs/MODEM.md); GPS runs on it, on demand (`phone-gnss test`,
Settings > Location, GeoClue for apps; docs/GPS.md; fixes seen indoors, the outdoor timing is not measured
yet); NFC reads NDEF tags (`sudo phone-nfc read`, tested only against test images, not a real tag yet);
the main, ultrawide, macro and front cameras work through libcamera and the Camera app (lens buttons,
flip, video, tap to focus; main camera autofocus since kernel #105; GPU software ISP; docs/CAMERA.md);
since 2026-12-04 every lens records hardware H.264 with stereo AAC; the new auto white balance (libcamera 0.7.2-19,
phone-hdrplus 2026.12.03) is on the development phone only, not in the 8.2 image (`pacman -Q libcamera` tells which);
daylight colour accuracy is not yet measured; USB host mode (VBUS for a USB device, kernel #112+)
is built but not yet tried with a device. The panel drops to 60 Hz on a still screen and back to 120 Hz on touch
(phone-idled, kernel #128+). Charging: 9 V USB PD at up to 2 A
below 35 C (about 17 W, the same as stock), 5 V on other chargers, with the stock temperature bands and
the USB plug overheat cut-off. Charge limit: Settings > Battery > "Limit charge to 80%" (kernel #96+). No charging below -10 C or above 50 C
(#125+). The cells are healthy (Qmax 2277/2256 mAh, about 95% of 2400), but the shown percent is the pack gauge's
remaining over learned full (1445 mAh), since it holds back about 820 mAh per cell as reserve, so it reads about 20
points below the gauge's own chemical estimate; the fix is a relearn cycle with the owner (docs/HARDWARE.md).
Fingerprint: the JIIOV JV0301 reader works through its TrustZone backend (`fpjv-backend`, built into every image;
`fpjvd` speaks fprintd's API). The owner enrolled a finger in first-boot setup on 2026-12-05; each accepted touch now plays a firm
click and a stored print tap-click-thud (the owner rated the stronger key haptics good, the enrol feel is not yet rated). Enrol in setup or Settings > Security > Fingerprints; the lock screen verifies through `fpjvd` and
hands phone-pin a single-use ticket (docs/SECURITY.md); the owner's finger unlocked the lock screen on the 8.2 image.
Not tried: a finger at passcode prompts, sudo or polkit (no PAM fingerprint module is wired). Not possible on this phone: alert slider (the 10T has none), USB 3 or
DisplayPort (the USB-C port is USB 2.0), SuperVOOC fast charging (not pursued). Google Camera and Gboard
cannot be ported (docs/GOOGLE-APPS.md). Full detail and sysfs paths in docs/HARDWARE.md. Do not promise
the owner a feature that depends on something in the "not" lists.

Software defaults: the Browser is our Chromium phone browser (one shared profile with every web app,
docs/BROWSER.md); the keyboard is phone-osk (squeekboard is only the fallback, docs/KEYBOARD.md); video and audio files
open in Player (`apps/player`, libmpv, docs/APPS.md "Player app"); Maps is Google Maps, a web app on the shared
Browser profile (`apps/google-maps`), and maps.google.com links open in it; the
assistant voice is Caro (Pocket TTS, docs/ASSISTANT.md). Apps added on 2026-10-17: Screenshots (Live Text,
markup; retired 2026-10-29, Photos took it over), Maps (our MapLibre app; replaced on 2026-11-25 by the Google Maps
web app, `apps/google-maps`, docs/APPS.md "Google Maps"); Settings > Screen time. Removed by the owner 2026-10-29: Translate, Galaga, Pong, RSS Reader, Tip, the
GNOME Calculator, Calendar, Clocks, Contacts, Maps (GNOME's), Podcasts, Text Editor, Video Player, Audio Player and Amberol, and the
Android Markor, Breezy Weather, Music Player and 2048; do not bring them back unless asked. Where the whole port stands, what is open and
what needs the owner: docs/STATUS.md.

Lock screen: a real Wayland session lock (`phone-locker`, docs/SECURITY.md). If the phone is locked (HTTP 423 from the API) there is no `/api/unlock`; `POST /api/seen`
unlocks it (with a PIN set it needs `{pin}`, checked by PAM) and `POST /api/lock` only locks (docs/API.md, "Lock screen"). Never try to get around the lock or the PIN; ask the owner.
Agent turns on OpenCode run against a warm server and answer in about 4 to 5 s.

## Other agents

The owner can switch between Claude Code, OpenCode Go, OpenRouter, Antigravity and Codex. All of them work in
`~/phone` and follow this file.

## Docs index (`~/phone/docs/`)

| File | Contents |
|---|---|
| HARDWARE.md | SoC, panel, touch, GPU, Wi-Fi, audio, battery paths and units, DSPs, sensors, buttons, suspend, what does not work |
| SOFTWARE.md | Services (system and user), session startup, filesystem layout, packages, logs, networking |
| SHELL.md | Home screen architecture, server modules, notifications, banners and the two trays, live reload, gestures, restarting each piece |
| APPS.md | Building web apps (manifest, theme, touch rules, storage), native apps, background services |
| WIDGETS.md | The home widget standard: sizes (small 2x2, medium 4x2, large 4x4), manifest `sizes`, the widget page contract, what app-check refuses, how the owner adds, moves, resizes and removes widgets |
| THEMES.md | Theme files, `index.json` schema, variables, scale and accent, terminal colors, making a theme |
| MODS.md | Mods: personal changes kept apart from stock (css, script, patch and service mods), when to make one, the Mods app, hooks and slots, the owner's OK, sharing, the API and tools, safe mode; MODS-V2.md is the design |
| SYSTEM.md | `phone-sudo` policy, guard config, snapshots and undo, boot safety and rollback, never-do list |
| API.md | Every `/api/*` route and event (single source of truth) |
| AGENT-USE.md | Phone use: operating apps and the browser with the screen tools, the cursor overlay, Stop, what is refused |
| TOOLS.md | The `phone-tools` MCP server: typed tools for agents (device status, toggles, apps, timers, alarms, weather, phone tasks, undo), `GET /api/device` |
| RECIPES.md | Copy-paste recipes for common tasks |
| TROUBLESHOOTING.md | Blank screen, server down, Wi-Fi, sound, sensors, safe mode, broken change, no boot |
| MEMORY.md | App freezer and low memory killer (phone-memd), per-app scopes, zram and VM tuning, WebKit memory limits |
| POWER.md | Screen timeout, doze, Battery saver, power measurement, what is done and what is not |
| BROWSER.md | The browser (Chromium with our phone bar, tabs, one shared profile), web apps and Add to Home screen, measurements, `/api/browser` |
| ANDROID-APPS.md | Waydroid: install, kernel options, windows, memory, idle stop |
| STEAM.md | Steam client, what it can and cannot run, controllers |
| APP-STORE.md | Bazaar (the app store) and user-level Flathub, why it was picked, what a new phone gets |
| ONBOARDING.md | The first-run welcome: pages, when it shows, `/api/welcome`, Settings > About > Welcome tour |
| MOBILE-APPS.md | Phone-friendly native apps to install |
| GOOGLE-APPS.md | Why Google Camera and Gboard cannot be ported, native alternatives |
| BOOT.md | Boot stages and timings, the boot splash and how to change its image, the shutdown screen, the kernel cmdline |
| CAMERA.md | Ultrawide camera through libcamera (simple pipeline, software ISP), PipeWire node, test commands, what is missing |
| GPS.md | Location engine (phone-locd, modem GNSS on demand), GeoClue, the Location switch, the outdoor test |
| MODEM.md | Modem stack and idle cost, phone-modem commands, the first-boot crash (fixed in kernel #117), call audio research, SIM checklist |
| SHARE.md | Quick Share: receive and send with Android over Wi-Fi, the on-demand phone-share unit, why AirDrop cannot work |
| IOS-APPS.md | Why iPhone apps cannot run here, and the routes that work (web or Android version, streaming the owner's Mac) |
| KEYBOARD.md | phone-osk: layouts, prediction, glide, dictation, toolbar, switching to squeekboard |
| ASSISTANT.md | Voice assistant: wake word, speech recognition, voices (default Caro), commands, measured latency |
| ASK.md | Ask from search: the push-up sheet's intents, streamed answers and agent tasks (`shell/ask.mjs`, `shell/ui/ask.js`), routing, latency, Stop, locked phone |
| VOICE.md | Offline dictation routes (`shell/dictation.mjs`, the `stream` option) |
| CALLS.md | Calls: the Phone app, the call framework (providers, history, lock screen call screen, status bar pill, earpiece and proximity), Google Voice (bridge, permissions), incoming calls with the screen off and their battery cost |
| GPU.md | Adreno 730 state, governor and frame-rate measurements, what is left |
| VIDEO.md | Hardware video decode and encode (iris): nodes, FFmpeg and GStreamer use, measured numbers, the browser path |
| ICONS.md | Icon shape, stock icons, how other icons are plated |
| TEXT-EDITING.md | Touch selection, Cut/Copy/Paste menus in every app, clipboard kept after the app closes |
| ACCOUNTS.md | Contacts and calendars synced with Google, Nextcloud, iCloud, Fastmail or any CalDAV/CardDAV server: sign-in, how a sync goes, conflicts, what is kept |
| SECURITY.md | The session lock, the PIN (PAM), lock policy, recovery, fingerprints (phase 2 status), storage encryption options |
| STATUS.md | Where the phone stands: verified, needs the owner, in progress, outstanding, not possible |
