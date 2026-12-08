# Home screen and shell

The home screen is a web page served by a small Node server and shown in a full-screen
WebKitGTK window. Verified against `shell/server.mjs`, `shell/*.mjs`, `shell/phone-shell.py`,
`shell/rotate.py`, `shell/ui/*`.

## Pieces

| Piece | File | Role |
|---|---|---|
| Server | `shell/server.mjs` | HTTP on 127.0.0.1:7777: static files, API, agent turns, file watcher, SSE events |
| Agents | `shell/agents.mjs`, `shell/threads.mjs` | Agent registry, command lines per thread, models, login, install, status; chat threads on disk |
| System | `shell/system.mjs` | Wi-Fi, Bluetooth, brightness, display, battery, about |
| Appearance | `shell/appearance.mjs` | Themes, display scale, text size, accent, icon style and shape, wallpaper, foot colors |
| Mods | `shell/mods.mjs`, `shell/ui/mods.js`, `apps/mods` | The owner's mods (CSS on the `data-part` hooks) kept apart from stock in `~/.local/share/phone/mods`, one sheet per page after the theme, live swap, safe mode, managed in the Mods app (docs/MODS.md) |
| Customize | `shell/ui/customize.js` | Wallpaper and Home screen controls (Settings > Appearance, opened from Home's edit mode too) and the live appearance apply |
| Undo | `shell/snap.mjs` | Calls `phone-snap` around turns; `/api/changes`, `/api/undo` |
| Helpers | `shell/util.mjs` | Paths, agent environment, `run()` (execFile, never a shell), settings, broadcast |
| Window | `shell/phone-shell.py` | GTK4 + WebKit window (class `phone.shell`), plus the native home indicator |
| Rotation | `shell/rotate.py` | Auto-rotate for apps via iio-sensor-proxy; home (workspace 1) stays portrait. The control center Rotation tile and Settings > Display toggle `autoRotate` (Auto or Locked, a portrait lock; the tile's icon is a padlock in a circular arrow since 2026-10-29). Locked, the sensor still runs in apps, and a quarter turn shows a translucent rotate button (a layer surface, namespace `phone-rotate-button`, 5 s) in the corner that is bottom left as the owner holds the phone (Android's place; since 2026-11-03: the screen's bottom right for a clockwise turn, its top left for a counter-clockwise one, `corner()` in rotate.py; 22 px from the side, clear of the 16 px back strips); a tap turns that app until home or another workspace (Android 9 style; Settings > Display > Rotate button, `rotateButton`, on by default). The unit needs `LD_PRELOAD=/usr/lib/libgtk4-layer-shell.so`; GTK loads only when the button first shows |
| Notifications | `shell/notifyd.py` | `phone-notifyd`: owns `org.freedesktop.Notifications` on the session bus, keeps the shade, history, Do Not Disturb, mutes; unix socket for the server |
| Notification routes | `shell/notifications.mjs` | Bridge to notifyd (socket), `/api/notifications/*`, the phone's own notifications (agent turns, battery), icon files |
| Alarms | `shell/alarmd.py` (system unit `phone-alarmd`, runs as the phone user with `CAP_WAKE_ALARM`), `shell/alarms.mjs`, `apps/clock` | Alarms and timers. alarmd arms one `CLOCK_REALTIME_ALARM` timerfd for the next alarm, timer or snooze, so the RTC wakes a suspended phone; nothing runs in between. Ringing: `pw-play` of the chosen sound with the sink raised to the alarm volume (restored after), the `warning` haptic every 2 s, a sleep and idle inhibitor, `bin/power-key wake`, a critical resident notification with Snooze and Stop (sent and handled on D-Bus by alarmd itself, so it works without the server), the Clock app opened when the phone was locked or dark (on a locked phone at unlock, if it still rings; the lock screen card has Snooze and Stop meanwhile). Power and volume keys (read from evdev only while ringing) snooze an alarm or stop a timer; swiping the notification away stops it. Stops by itself after `ring` minutes and leaves "Missed alarm". Control socket `/run/phone-alarmd/sock` (`reload`, `status`, `stop`, `snooze`). Restart: `sudo systemctl restart phone-alarmd` |
| Battery use, night light | `shell/usage.mjs`, `shell/nightlight.mjs` | CPU time per app cgroup since unplugged; `hyprsunset` in the user unit `phone-nightlight.service` plus two timers for the schedule |
| Display filters | `shell/displayfilter.mjs` | Colour correction, grayscale and inversion as one Hyprland screen shader (`/api/displayfilter`, Settings > Accessibility > Display) |
| Screen recording | `bin/screenrec`, `shell/screenrec.mjs`, `shell/ui/screenrec.js` (home status bar), `shell/ui/screenrec-cc.js` (tile) | wf-recorder in the transient user unit `phone-screenrec`; flag file `$XDG_RUNTIME_DIR/phone-screenrec` while it runs; the clock pill on the home status bar and a red dot in the native status bar show it |
| Updates, storage, default apps | `shell/updates.mjs`, `shell/storage.mjs`, `shell/defaults.mjs`, `shell/ui/settings-system.js` | Settings pages Software update, Storage, Default apps |
| Screenshots, Translate, Screen time | `shell/shots.mjs`, `shell/translate.mjs` (+ `translate-worker.cjs`), `shell/screentime.mjs`, `shell/ui/settings-screentime.js` | Live Text and markup for screenshots (tesseract on demand); on-device translation (Bergamot WASM worker, exits when idle); time per app from Hyprland focus events (socket2, no polling; the home screen and locked time are not counted) with daily limits that notify. Settings > Screen time |
| Search | `shell/ui/search.js` | Pull down on an Apps page: apps, Settings pages, contacts, calendar events, reminders, notes, recent chats (only chats with a message; agent logo, "Agent · last message"), files; local only |
| Control center routes | `shell/controls.mjs` | `/api/controls*` (one fast read of all quick settings, volume, flashlight, cellular, media), `/api/tray` |
| Device state, agent tools | `shell/device.mjs`, `shell/mcp/phone-tools.mjs` | `GET /api/device` (one structured read of the phone: CPU, battery, network, display, apps...) and `/api/device/weather`; the `phone-tools` MCP server that gives every agent typed tools on top of the API (docs/TOOLS.md) |
| Overlay | `shell/phone-shell.py` (class `OverlayHost`); `shell/phone-overlay.py` is only a stub | Layer-shell surfaces above every app: top-edge strip and one transparent WebKit surface (banners, both trays, volume/brightness HUD, charging toast), hosted in the same process as the home window |
| Overlay UI | `shell/ui/overlay.{html,css,js}`, `shell/ui/trays.{js,css}` | The page shown by the overlay; `trays.*` adds status bar hints and the unread count to the home page |
| UI | `shell/ui/` | `index.html`, `style.css`, `app.js` (home logic), `settings.js` (Settings view) |

No dependencies, no build step. Server code uses Node built-ins only; keep it that way.
Module routes: each of `agents`, `system`, `appearance`, `snap`, `notifications`, `controls`, `device` exports `handle(path, method,
body, url)` returning a JSON value, or `undefined` when the route is not theirs (`url` is the request URL, for modules
that read the query string; most ignore it). To add a route
group, create `shell/mine.mjs` with that shape, import it in `server.mjs` and add it to the
`MODULES` array. Small one-off routes can go in the `if (p === ...)` chain in `server.mjs`.

## What a turn does

`POST /api/chat` -> the message goes to a thread (see docs/API.md, Threads) -> server takes a
`phone-snap pre` snapshot -> builds the agent's command line from the thread (`buildArgs` in
`agents.mjs`: native session id, model, effort) -> spawns the agent CLI inside `systemd-inhibit`
(phone stays awake) with cwd `~/phone` -> parses its JSON output into `text` / `tool` / `thinking` /
`status` / `error` events, each carrying the thread id, and saves the messages to
`threads/<id>.json` -> on exit takes `phone-snap post` -> emits `done` with the change count.
Native session ids seen in the event stream are saved on the thread at once, so the next
message of that thread resumes the same CLI conversation. One turn runs at a time on the
phone; later messages wait in a queue. `current.json` records the thread id, so a turn picked
up after a server restart lands in the right thread. Agent flags and the model lists
are in `agents.mjs` (all CLIs run in their non-interactive, permission-skipping modes);
storage is `threads.mjs`. Pure parts are checked by `node shell/test/agents.test.mjs`. Opencode turns attach to a resident `opencode serve`, the user unit `phone-ocserve.service` (`systemd/phone-ocserve.service`, Restart=always; `agents.mjs` warmOpencode checks its health and restarts it; docs/API.md `/api/agents/warm`, docs/ASSISTANT.md "Lifecycle"): the CLI alone spent 3.2 s per turn starting up (measured 2026-10-18, 6 to 7 s per answer cold, 4 to 5 s warm; the rest is the model's first token). The undo snapshot runs while the agent starts. Infinite CSS animations are banned in the thread view and History (a running turn drew 120 Hz frames; now one commit per second, the elapsed clock). opencode's vague "Unexpected server error" (bad model id, provider outage) is rewritten to a clear message in `errText`. Code blocks in the thread view carry a Copy button (`.cpy`, handled in chat.js).

## Window and native surfaces

`phone-shell.py` makes these things, all in one process:

1. The WebKit window loading `http://127.0.0.1:7777/`, maximized (tiled, not fullscreen, so the
   layer-shell bars stay visible), pinned to workspace 1 by the window rule `home-screen` in
   `hyprland.lua`. If the server is down it retries the load every second.
2. `phone-status` (class `StatusBar`): the native status bar on app workspaces, `STATUS_HEIGHT` 40 px
   with an exclusive zone, so tiled apps start under the camera cutout. Time on the left; moon (Do Not
   Disturb), Bluetooth, Wi-Fi and battery on the right. Pulling it down opens the trays. On the home
   screen it is hidden (the page draws its own bar) and only a thin gesture strip remains.
   A focused Chromium window (a web app, class `chrome-<host>_<path>-Default`, or a browser tab) gives the bar
   its page colour as background, with light or dark text by relative luminance (`StatusBar.set_app_color`,
   driven by the `activewindowv2` event). The colour, first found wins: the page's own colour now (the browser
   reports it per window on `$XDG_RUNTIME_DIR/phone-shell-color.sock`, `watch_webcolors`; docs/BROWSER.md
   "Status bar colour"), the web app's colour from its last run (`~/.local/share/phone/webcolors.json`), the
   manifest `themeColor` (`apps/<id>/manifest.json`; the class map is rebuilt when an unknown `chrome-` class
   gets focus), else the theme. Other apps keep the theme's bar colour.
3. `phone-nav` (`set_nav_mode`): the bottom gesture bar, always mapped (so exclusive zones stack in a
   fixed order), in three modes. `full` in an app: a 28 px bar with a pill. `kb` while the on-screen keyboard
   (phone-osk) is up (any workspace): a 44 px bar with a hide-keyboard chevron at the right, the keyboard sits above
   it. `ghost` on home without keyboard: invisible, no input, zone 0. Over a full screen app or a game
   (below): `imm` (no pill, zone 0, only the bottom 24 px take touch) and `peek` (pill shown for a few
   seconds after a first swipe, zone 0). The keyboard is hidden
   (SetVisible false) on workspace and focus changes, screen off, Back, the chevron and a swipe up on
   the bar.
4. `phone-edge` strips (class `BackEdge`, `EDGE_WIDTH` 16 px): a transparent layer-shell strip on the
   left and right edge of every app workspace (two strips, `BackEdge("left")` and `BackEdge("right")`; both edges since 2026-10-29, as on Android), the back gesture (below), with an arrow hint
   (class `BackHint`, layer `phone-backhint`, no input). The hint surface maps at touch-down, so the
   first move already draws; it snapshots only a small cairo node around the circle (`HintArea`),
   and its springs run on the GTK frame clock (tick callback) only while it moves.
   Corner swipe (off by default, Settings > <agent name> > Swipe from a corner, `cornerSwipe` in the assistant's
   config.json): two `phone-corner` surfaces (class `CornerZone`) over the ends of the pill bar, each `CORNER_FRAC`
   (24%) of the screen width (64 to 160 px, `zone_w`, 130 px at scale 2) and `NAV_HEIGHT` tall, so the middle half
   stays the pill's (home, switcher). Mapped by `Shell.corners_sync` only while the setting is on, an app or home is in
   front, nothing is locked, the keyboard is down and no full screen app hides the bars. After 12 px a swipe up and
   inward at 15 to 80 degrees tracks a glow from the corner (`CornerHint`, layer `phone-cornerhint`, no input), ticks
   at 80 px (or a 40 px flick at 0.45 px/ms) and opens the assistant at the lift (POST /api/assistant/start
   {trigger:"corner"}). Steeper than 80 degrees (to 115) waits: if the thumb then curves in under 80 degrees it
   turns into the corner swipe, else the lift is a plain flick home. Flat along the bar switches apps like the pill.
   A swipe that starts in a corner never opens the switcher. Until 2026-11-17 the zone was a fixed 56 px, and most
   thumbs landed on the pill instead, whose slow drag up became the switcher card. The log has one line per
   decision (`corner zone (right): corner at 52 deg`) and per outcome.
   The back strips end above the bar (exclusive zone 0 keeps them out of the pill bar's zone), so a start inside a
   corner zone is always the corner's. A thumb aiming for the corner often lands just above the bar, on the foot
   of a back strip: a start in its bottom `CORNER_EDGE_BAND` (32 px) with that corner zone mapped is held for 12 px,
   then up and in at `CORNER_EDGE_DEG` (35) to 115 degrees goes to the corner zone (`BackEdge.hand_to_corner`, log
   `back edge (left): up and in above the corner, corner swipe`); flatter stays Back, as anywhere on the edge, and a
   steep one handed over that never curves in does nothing (no flick home from the side edge). #1413, 2026-11-17.
5. `evict_from_home`: home holds only the shell. An app window that opens on workspace 1 anyway (Steam
   Big Picture does, because a child process opens its window and the `hypr exec` workspace rule
   misses it) is moved to its own empty workspace and the screen follows it. Floating dialogs stay.
   A Steam window is followed only while `$XDG_RUNTIME_DIR/phone-steam.shown` is under 3 minutes old
   (bin/phone-steam sets it, bin/phone-steam-run clears it when a game starts), so Big Picture mapping again
   after a game was swiped away stays in the background.
6. `block_pinch()`: WebKit's own `GtkGestureZoom` is switched off on the home and overlay views, plus a
   capture-phase zoom gesture and a zoom-level pin. The pages add a viewport meta and `touch-action`.

Apps from `apps/<id>` open inside the home page as an overlay iframe on workspace 1. Native apps,
and the site web apps from `shell/webapps.mjs` (Chromium `--app` windows), get their own workspace
(`[workspace empty]`); see docs/APPS.md.

## Gestures (iPhone style, no nav buttons)

- Pager: [Apps 1] [Apps 2] ... [App Library]. Apps 1 is the first page and the default home (`HOME_PAGE` = 0 in app.js): boot, unlock and the home gesture land on it; coming back from an app launched on another Apps page keeps that page (the app shrinks into its icon, iOS). The home gesture on the bare home screen (nothing open: no app, folder, sheet, search, menu or edit mode) goes to Apps 1 from any page (`goHome`, `bare`). A swipe right on Apps 1 rubber-bands: there is nothing left of it. Apps inside the page run under the home status bar and over the pill strip (`#homebar`); while one is open both take its colour (`appBar` in app.js: the app's `<meta name="theme-color">`, watched with a MutationObserver, else its page background; light or dark text by luminance), so it reads as a full screen app instead of a window under the wallpaper. Dots show every page. Long press (480 ms, press haptic) on an empty spot opens the customize sheet.
  The Agents page that sat left of Apps 1 is gone (owner 2026-11-14: "I don't want the agents to be on the far left page of the home screen anymore"). The agents live in the Agents app (`apps/agents`, docs/APPS.md "Agents app"): `POST /api/navigate {view:"agents"}` opens it (`showAgentsApp` in app.js), `{view:"transcript"}` opens it on the latest chat, search results and notifications open it on their chat (`#thread=ID`), and the share sheet's "Ask agent" puts its text into the app's chat box (`composeToAgents`: the shared `draft` in localStorage when the app is still loading, else the `compose` event). The home page still runs one `createChat` (chat.js) with no page markup (the page-only elements are detached stand-ins): it keeps the event stream, the thread sheet a notification can open without the app, and the picker sheets; `window.phoneAgentsHost` lends the app haptics, toasts, Settings and the undo confirm sheet.
  Agents app layout (chat.js on `apps/agents/index.html`): the large title (the agent's name, theme/name.js), History (clock icon, the History sheet), New chat (compose icon) and More (three dots: Undo last change, Agent settings; `#plus-btn`, the menu opens under it, in the app icon menu's look: 262 px wide on the right edge, a line between rows, an icon at the end of each). Then the chat box as the hero card (`#agentbar.hero`): the field (three lines, grows), mic and Send, then Provider, Model and Effort pickers (Model and Effort only for an agent that has them). While the chat the composer continues is running, Send steers it (placeholder "Steer <agent>...") and Stop is on that chat's "Working now" card. Below: "Using the phone" (the phone-use card with Stop), "Working now" (one live card per running turn: logo, title, elapsed time, what it does now, Stop; tap opens the thread view; the clock ticks once a second only while a turn runs and the app is visible), then "Recent", the last three chats as one card, with "Undo last change" beside the label. Empty states (`#ag-empty`, `data-kind`): "No chats yet", or with no agent signed in "No agent signed in" and an "Open Agent settings" button. Everything else is in the History sheet (full height, search, New chat, Archived, Recently deleted). A hardware keyboard: Escape closes the top sheet or menu, "/" or Ctrl+N starts a new chat.
  Row actions (chat.js "row actions", style.css "agents2"). Agents app rows: a swipe RIGHT on a row dismisses it: a red Delete tile follows the row's left edge, past 40% of the width (tick) or a quick flick right deletes, the rows below close the gap and an Undo toast shows for 4.5 s (`POST /api/threads/:id/restore`). Chats sheet rows (no pager there) swipe left, iOS Mail style: Archive (Unarchive in the Archived group) and Delete tiles follow the right edge, a partial swipe leaves them open, past 55% Delete takes the whole reveal and letting go deletes. A running chat offers only Delete and asks first ("Stop and delete", `DELETE ...?stop=1`). Long press (480 ms, still finger) on any row: a copy of the row lifts above a scrim with a menu: Open, Rename (a sheet with the title field), Archive or Unarchive (Stop while running), Delete. The Chats sheet ends with an Archived group and "Recently deleted" (`GET /api/threads/trash`, tap a chat to restore it). The row gesture follows its finger through document listeners that exist only while the finger is down; tiles exist only while a row is off its rest place; one rAF spring per moving row writes transforms, then stops.
  No scroll bars: `* { scrollbar-width: none }` and `::-webkit-scrollbar { display: none }` (style.css "agents2") hide them on every scroller of the home page; momentum scrolling is unchanged.
  Fling bounce (`edgePull` in settings-motion.js: the Settings root and pages, chat `csBody` and `trList`): WebKitGTK stops a fling dead at a list end (it zeroes the velocity there; its fling travels v/4, decelFriction 4, where iOS goes v/2). For 2.5 s after a lift, edgePull's passive scroll listener reads the fling speed; reaching an end faster than 300 px/s makes the list overshoot by x = v t e^(-12t) through the iOS rubber band (peak at 83 ms, about 27 px at 2000 px/s, back by 0.75 s). Not under Reduce motion, on a side with a hook (pull to refresh), or with a finger down; a finger landing ends it. Outside those 2.5 s the listener returns at once.
  Voice chats: titles, the last-message line, History search and the user bubble show the words the owner said, not the voice assistant's wrapper prompt (`voiceWords` in chat.js; the bubble gets a small "Voice" tag). Voice tasks ("[Voice assistant task] ...") count too, and their History line (Settings > History, the phone-snap description) keeps the words: `snapLabel` in shell/snap.mjs stores `[Voice assistant task] "<words>"` (up to 150 characters) where the old 80-character cut left one letter. Tool steps show the tool in words ("phone_list_apps" reads "List apps", `stepName`), and stray `<think>` tags in an answer are dropped.
  Thread view: user bubbles are tinted with the accent; tool steps sit on one thin line; code blocks have a bar with the language and Copy, and the code scrolls sideways inside the block. Reopening the thread that is already built, with no new messages, keeps its nodes (`renderMessages`), so the sheet starts at once.
  Full bleed and scroll edges (style.css "agents full bleed"; only the Agents app has `#page-main` now, and its app.css sets small `--ag-et`/`--ag-eb`): `#page-main` is taller than the pager by the status bar above and the home bar below (`--ag-et`, `--ag-eb`; `#pager` clips sideways only, `overflow-x: clip`, and `#statusbar` and `#bottom` have z-index 3), so the list runs edge to edge and scrolls under both. `#ag-scroll` is the one scroller and holds everything: `#ag-top` (the header, `position: sticky; top: 0`), the hero `#agentbar` (no longer sticky; its bottom blur strip `#composer::before` is off), the cards and a spacer for the home bar (`#ag-scroll::after`). The sticky header has a `::before` strip: a tint of the theme `--bg` (`--edge-tint`) and an alpha mask that fades it over `--edge-ramp`, so rows fade out instead of being cut. No backdrop blur: on this GPU the blur strips cost about 4 ms a frame while scrolling and dropped the thread view's open and close to about 70 fps (A/B 2026-10-17). The thread view does the same: `#tr-body` fills the sheet, `#tr-head` and `#tr-compose` float over `#tr-list`, `#tr-body::before` and `::after` are the strips (a solid `--bg` that fades over the ramp), and a ResizeObserver in chat.js (`trEdges`) sets `--tr-t` and `--tr-b` (their heights) on `#transcript` only when they change. No timers, no animation, and no scroll work beyond edgePull's fling check (idle except for 2.5 s after a lift): a still page renders nothing. Do not put a mask on a scroller (it re-renders the whole list each frame); keep the mask on the small strip.
- Home pill on the plain home screen (bottom zone, iOS rules): the app switcher follows the finger from
  the first move: the card row rises 1:1 with it, the backdrop fades in, sideways movement moves the row.
  At the lift: if the finger paused 140 ms (`HOME_PAUSE_MS`) past 6% of the height, the switcher opens
  (thud); a quick swipe up (over 0.35 px/ms, `HOME_FLICK_V`) without a pause drops the switcher and goes
  to Apps 1 from Agents or any other Apps page (tick; on Apps 1 a tap haptic only); a slow release past 12%
  opens the switcher; shorter, or pulled back down, it goes away. A drag along the bar is the quick switch
  to the last app. With a sheet, folder, web app or popup up, the pill keeps the plain rules: a flick up
  (over 40 px) closes it (tap), a slow drag past 12% that pauses 170 ms (or past 45%) opens the switcher;
  in a web app a sideways swipe goes to the last native app.
- Native pill (apps on other workspaces, iOS rules): a quick swipe up (over 40 px, not moving down at the
  lift) goes to workspace 1 (tap). A slow drag (under 0.8 px/ms, past 24 px) hands the finger to the home
  page: the app shrinks into its switcher card under the finger (`phonePill`). At its lift: a pause of
  170 ms (`PAUSE_MS`) past 12% of the height (`PAUSE_FRAC`) opens the switcher (unless the finger then
  flicked on up over 1 px/ms: home). Since #187 a hard slow-down counts as that pause at once (Launcher3's
  MotionPauseDetector: under 0.31 px/ms, `PAUSE_SLOW`, and under 60% of the speed over the last 90 ms,
  `PAUSE_DROP`); a move over 1.55 px/ms (`PAUSE_FAST`) after such a pause disarms it again; else a release moving up over 0.35 px/ms (`HOME_V`) or past 25% of
  the height (`HOME_FRAC`) goes home; else the app comes back. "Tap empty space" in the switcher goes home
  (thud). Swipe right along the pill (over 40 px) goes to the previous app, again for the one before it;
  swipe left walks forward toward the app the walk started from (iOS app stack: the order is taken from
  Hyprland's focus history when a walk starts and kept while swipes come within 8 s, `QS_KEEP_S`; at
  either end nothing happens) (tick). The stack is the switcher's cards in their order (owner 2026-11-27,
  `stack_clients`): one entry for all browser tabs (the tab used last), and the home page while an app is open
  inside it (app.js sends `web-app` on open and close). That app's own pill sends `quick-switch` with the
  direction, so its swipe walks the same stack (before, either direction jumped to the last window app), and its
  touch-down copy (`page_capture`) becomes its picture for a swipe back. Not in the stack: apps closed for memory
  and windowless apps (the switcher lists them after the windows). The app follows the finger: past 14 px sideways
  (`QS_TRACK_PX`, over 1.5x the vertical) the motion layer (motion.py `slide_*`, drawn by motiond) carries the
  app's touch-down picture 1:1 with the finger and the app beside it comes in 12 px behind (its last picture: this
  session's pill capture, else its switcher thumbnail), with a short rubber band at either end of the stack. At the
  lift, past 40% of the width (`QS_COMMIT_FRAC`) or flung over 0.5 px/ms (`QS_FLING_V`) switches, else it springs
  back; the spring starts at the finger's speed. The app changes under the layer at the lift with no workspace
  animation. Since 2026-11-27: the neighbours' pictures are read at the touch-down (`MotionController.preload`), not
  when the slide starts (they were plain grey cards for their first frames), and a touch while a slide still
  settles catches it (iOS): no screencopy then (it copied the layer's own frame, both apps half in view, and the
  next slide carried that picture as the app), the settle stops under the finger (`slide_hold`) and the next slide
  starts from where the app is on screen (`catch`, `base`), so a run of flicks walks the stack as one motion; a
  touch that turns out to be something else lets the settle go on (`slide_unhold`). Without the app's picture by
  the lift (a very quick flick) the switch is the plain one (`switch_app`): it slides when Hyprland's workspace id
  order matches the finger (a higher id comes in from the right), else it crossfades, so an app never moves
  against the finger (`WS_SLIDE` for that one switch, `WS_ANIM` back 450 ms later). Hyprland's own swipe
  (`gestures.workspace_swipe_touch`, `hl.gesture`) cannot do this: it is an edge swipe or a touchpad gesture in
  workspace id order, not the pill in recent order. Home and the switcher go through
  Hyprland's request socket (`hypr_lua`, about 0.5 ms; spawning `bin/hypr` took 6 to 20 ms).
  The pill takes no screenshot (see Switcher, Thumbnails). In a web app or browser tab the touch-down also arms picture
  in picture (`pip_arm`: one F24 key press for the page), and a lift that leaves (home, a quick switch, a corner
  swipe: `pip_leave`) floats a video that plays with sound; the floating window's grip is `PipGrip`
  (docs/BROWSER.md "Picture in picture").
- Back gesture (one behaviour and one look everywhere, owner 2026-10-29: "just like Android"). Swipe in from the left or
  the right screen edge (16 px zone: `EDGE_WIDTH`, `BACK.EDGE`), within a 1.5 slope, or flick inward (over 26 px at
  0.55 px/ms or more, `FLICK_BACK_PX`, `FLICK_BACK_V`). Arming follows Android 14: 18 px in (16 dp, `BACK_ARM`/
  `BACK.ARM`) once the swipe is 100 ms old for a slow finger down to 10 ms for a fast one; pulling back 35 px (32 dp,
  `BACK_RETREAT`) from the deepest point disarms it, and coming back in 16 px (`BACK_REARM`) arms it again. 64 px
  (`BACK_DIST`/`BACK.DIST`) is now only the pill's full stretch. The thing that follows the finger is
  a dark capsule with an arrow: it comes in from the edge, follows the finger up and down, grows from 22x44 to 40x58 px as
  the swipe nears the threshold (the chevron forms on the way), rubber-bands past it. Arming (past the threshold) gives a tap
  haptic (`tap`, 16 ms; was the fainter `tick` until 2026-11-14, owner: a haptic with the back swipe phone-wide; Settings'
  own interactive back slide gives the same tap as it passes 42 percent) and turns it light with a small pop. Lift armed: Back, it pushes on and fades (160 ms). Lift short of it or pull
  back: it springs out. Three code paths draw this and must be kept in step: `ui/backhint.js` (shared by the home page,
  strips `#edge` and `#edge-r`, and the overlay page, which takes the gesture while a tray is open) and
  `phone-shell.py` `BackHint` (cairo, for app workspaces; same numbers). What Back does:
  - Home page (apps in the page, Settings, folders, switcher, sheets): app.js `goBack()` closes the topmost thing; an app
    with pages of its own sets `window.phoneBack = () => true|false` (docs/APP-DESIGN.md section 8), else Back closes the app.
    Settings nested pages keep the interactive slide from the left edge (predictive back: the page follows the finger, no
    pill); from the right edge, and on the root list, the pill and `settings.back()` do it.
    Predictive back to home (Android 14+, 2026-11-03): when the Back would close an app inside the page (nothing above
    it, no text field up, and the app says it has no step of its own to go back: `window.phoneBackPending()` false, from
    theme/app-kit.js, or no `window.phoneBack` at all), the app shrinks with the finger toward 90% (full at 45% of the
    width), rounds its corners, drifts the finger's way while staying 2% off the screen edge and follows the finger up
    or down a little; home shows around it and the arrow stays. Lift armed: the close into the icon starts from there;
    otherwise it springs back. Apps that may go back a step get the arrow alone, as on Android for apps that have not
    opted in. app.js `backPreviewView`/`backPreviewMove`/`backPreviewEnd`, CSS `#appview.bp`; harness state back-preview.
  - Native apps: the shell sends a key from the uinput device `phone-keys`, from a worker thread (`go_back_async`):
    Alt+Left to browsers (`BROWSERS`: Chromium, Firefox, Epiphany, Angelfish and others if installed from Flathub), Escape to other apps (journal:
    `back: Escape to <class>`). With the keyboard up, Back hides the keyboard first.
  - Back at the top level of a native app: Player and our own apps close themselves on Escape; GNOME Software does
    not, so `BACK_CLOSES_AT_ROOT` (`phone-shell.py`) lists classes where the shell checks the window title 350 ms after
    the key and goes home when it did not change (a search being cleared also looks like that; accepted).
  - Chromium web apps and the browser: at a page with nothing behind it (`navigation.canGoBack` false) Alt+Left would do
    nothing (the swipe "did not work" on Voice, 7 swipes in a row, 2026-10-29); `config/chromium-webapp/cs.js` catches the
    key there and the worker (`bg.js`, message `home`) calls `POST /api/navigate {view:"home"}`: Back at the top level
    closes the app to home.
  - Trays: the overlay page closes the open tray (`overlay.js`, `backEnd`).
- Transcript sheet: drag the top bar down. Session card: tap the prompt for the transcript,
  swipe down on a finished card to dismiss. Switcher: drag sideways to scroll, tap a card to open it, swipe it up to close the app,
  swipe down or tap empty space to leave. Lock: swipe up. Popups: tap outside or swipe down.
- Top edge, pull down (home screen and every app): the pull-down (quick settings and notifications, next
  section). It starts only in the top band (owner, 2026-10-19): the native strip (`STRIP_HEIGHT` 14 px), the app
  status bar, and on the home screen the page's `#statusbar` (`homePull` in app.js). More of the top takes it since
  2026-11-07 (the owner found it hard to grab): over an app inside the page, its top band (`TOP_ZONE` 60 css
  px under the status bar, `theme/toppull.js`, attached by app.js to apps on the shell's origin and by
  `theme/app-bridge.js` inside apps on their own origin, which post `{phone:"pull"}` to the shell). A tap there stays
  the app's; only a drag down claims it, and not over a text field, a slider (`.pk-noshade` opts an element out) or
  content that can still scroll up. On the home screen (owner, 2026-11-08 evening, modern Android) a pull down anywhere on an
  Apps page opens the pull-down and a swipe up anywhere above the dock opens search (it rises from below, following the
  finger; search.js pull(dy, t, up)). The App Library scrolls itself, so there only the status
  bar pulls the shade. Not in a folder, edit mode, over a list scrolled down, or from the dock and the bottom edge.
  The customize sheet's "Swipe down on Home" setting is gone. The native strip and the status bar over native windows are unchanged.
  The status bar band (the page's `#statusbar`, under the strip) pulls the shade over an app or Settings in the page
  too (`overApp` in homePull, 2026-11-18); a tap there stays a tap. The status bar's zone keeper (`phone-zone`, a
  see-through 40 px layer on TOP) must never take a touch: GTK resets a window's input region to the whole window
  each time it lays it out, and the keeper emptied its region only once, in an idle callback at start, which GTK's
  own layout then undid (a fresh phone-shell already failed). So it sat over the top 40 px of home and of every app in
  the page and ate each touch there: a pull that started just under the 14 px strip did nothing (owner 2026-11-18: "if
  i swipe down from very top of screen sometimes the notifications tray wont come down"; Home at y 60 to 130 panel
  px: 0 of 21 pulls). The keeper now empties its region on map and after every layout, and a touch that still
  reaches it pulls the shade (journal `zone keeper: took a touch`). Pull counts per band: the maintainer's unpublished notes. Over a fullscreen app the strip needs 28 px of travel before the pull starts
  (`PULL_START_FS`), so a stray touch near the edge of a video or game does not open it, and while the bars are
  hidden there the first pull only shows the status bar (next item). Blocked while the lock screen is up (the
  server refuses `POST /api/tray` then too).
- Search (`shell/ui/search.js`, iOS Spotlight style): swipe up on an Apps page (since 2026-11-08 evening). The view
  follows the finger and opens past 70 px or on a flick, with the field focused and the keyboard up. Results as you
  type, all local: an answer line (arithmetic such as `12*7+3` or `15% of 80`, units such as `5 km in mi`, `70 f to
  c`, `2 gb in mb`; tap copies it), Apps (exact, prefix, word prefix, initials, substring from 3 letters, then letters
  in order; recent use adds a boost, counted from grid launches and search launches in localStorage `sr.use`),
  Settings pages, recent Chats, Files in `~/Pictures` (one level of subfolders) and `~/Downloads` by name
  (`GET /api/search/files?q=`, `shell/searchfiles.mjs`, read on demand, the listing is dropped 20 s later; a tap
  opens the file with `xdg-open` through `POST /api/search/open {path}`), Contacts (name, company, number, email),
  Calendar (30 days back to 6 months ahead, coming events first), Reminders and Notes (2026-11-07: contacts,
  events and reminders read once per opening on the first query of 2 or more letters, notes through
  `GET /api/notes/search`; a word must start with a query of up to 3 letters, longer ones match anywhere), each
  with its app's icon; a row opens that app at the item (`launchAt` in app.js: `#contact=ID`, `#date=&event=&occ=`,
  `#item=ID`, `#note=ID`, as the Agents app takes `#thread=`), and "Search the web" last (opens the
  browser only when tapped). Apps inside a folder show their own icon in the results (they used to be blank). An empty field shows only one row of four recent apps (owner: room to swipe search
  away). Look (iOS Spotlight): the home screen stays visible and still under a frosted pane that fades in with the pull:
  `.sr-snap`, a snapshot of the wallpaper and the icons on screen drawn small (1/6) and blurred on a canvas when the
  pull starts (2 to 4 ms; a live backdrop blur re-blurred the screen every frame), under a `--bg` tint (`.sr-bg`),
  following Settings > Appearance > Glass (a plain tint at Glass 0). Motion: one progress value drives every
  property (pane opacity, field and list opacity and slide), set from the newest finger sample each frame while
  pulling (finger to frame about 4 ms), then one spring from where the finger left it at the finger's speed
  (reversible at any point, a slow release mid-way goes back smoothly). The keyboard comes up with the open: the
  field takes focus and the page asks for the keyboard one frame after the open spring starts, so it slides up
  alongside the pane (2026-10-21; it used to wait for the spring to rest, about 0.4 s; the
  covered-height padding below is applied once the spring rests). It is sent away as the close begins (Cancel, a tap or swipe on the empty area, Back, the home
  gesture), so it slides down while the pane fades, as on iOS (2026-10-21; it used to wait for the close spring
  to rest, about 0.4 s, then faded on its own). While search is open or pulled the page sends `{op: "osk-over",
  on}` and `fit_home` in phone-shell.py keeps the home window at full height under the keyboard instead of
  shrinking it above the keys: the keyboard leaving resizes nothing, so the grid is already drawn under it (the
  shrunk window showed Hyprland's dark background where the keyboard had been, then the grid popped in once the
  window grew back). The shell tells the page how much the keyboard covers (`phone-kb-inset` event, logical px
  and screen width) and the pane pads its bottom by that (`--sr-kb`); a close in flight keeps the old padding. A
  touch on the dismiss zone keeps the field focused, so a dismiss drag that springs back keeps the keyboard. Frame stats in `/api/ui-text` motionHome
  (`srDrag` with `lagAvg`, `srOpen`, `srClose`, `srSnap`); typed results sit on a glass panel like the trays (text measured about 14:1). The grid
  never moves: the window is not shrunk while search is open (above), and `html.sr-open` still keeps `#app` at
  its full height for a keyboard that was already up (window shrunk) when search opened; it is let go once the
  window is full height again. With the
  keyboard up the home pill is hidden on every page (style.css, `@media (min-aspect-ratio: 3/5)`), so it never
  sits on top of the keys. Enter opens the top row. Close: Cancel, Back, the home gesture, or the empty area below: a tap, or a
  swipe up or down that follows the finger and closes past 60 px or on a flick. Nothing runs while it is closed.
  Every motion ends fully open or fully closed (searchhang lane, 2026-11-18). The owner saw the pane hang half
  faded over Home: a dismiss drag whose lift came in the same frame as its last move found that move's paint frame
  still pending, so the spring never started. Each spring now starts its own frame loop (`springTo` cancels any
  pending frame), and a watchdog runs while anything moves: a spring with no frame for 400 ms or still running after
  1.5 s jumps to its end, a drag with no finger input for 4 s goes back to the nearer end, and a hidden page finishes
  at once. `motionHome.srWatchdog` in `/api/ui-text` counts the times it stepped in (`why`, `p`, `target`); 0 is
  normal. The harness state `search-race` stresses these paths (move and lift in one frame, a pull during the close,
  touchcancel, phone-away, a resize, starved frames, fast cycles) and fails on a pane not at rest within 1.5 s.
- Keyboard up when home comes back (2026-10-21): the home window is shrunk above the keyboard
  only while it is up on home (`fit_home`), so leaving an app inside the page, Settings or a native app with the
  keyboard up used to show a 4-row grid and Hyprland's grey below the window for about 330 ms. Now `kb_away` in
  phone-shell.py grows the window to full height under the keyboard first and sends the keyboard away
  `KB_AWAY_MS` (120 ms) later; `home_kb_away` keeps `fit_home` from shrinking it again until the keyboard has
  gone (or for 1.5 s, if a field on home kept it). It runs on the switch to workspace 1, on the home gesture on
  the keyboard bar (which now also closes an app inside the page or Settings, as for a native app) and on the
  page's `{op: "kb-away"}` (app.js `kbAway`, sent when an app inside the page or Settings closes). In the page,
  `#app` keeps the full window height while an app inside the page, Settings or a folder covers it and the
  keyboard shrinks the window (`kbHold`), and `measure()` keeps the grid rows of the full height window for any
  keyboard-shrunk window (`kbShrunk`, the same squat test as the style.css pill rule), so the grid never lays
  out with fewer rows.
  A field on home letting go (2026-10-21, folder rename done, the Agents composer or a Settings field
  blurred, the first Back in an app inside the page) left the same grey strip: phone-osk hides itself 120 ms after
  the field lets go and the window grew only after that. app.js `kbFieldOut` (focusout on the page and on the
  document of an app inside the page) now sends `{op: "kb-away", blur: true}` when a text field loses focus to
  something that is not a text field: `kb_away(hide=False)` grows the window at once and lets the keyboard go by
  itself; still up after `KB_BLUR_END_MS` (600 ms), home shrinks above it again, and a field that takes focus within
  600 ms sends `{op: "kb-stay"}` to do that at once. Blurs the page makes itself (folder rename done by the scrim tap
  or Enter, Back in an app inside the page) go through `kbBlur`: `kbAway` first, the blur 120 ms later. The
  keyboard bar's chevron on home also goes through `kb_away`.
- Full screen apps and games (iOS games): while the focused window is fullscreen (Hyprland fullscreen 2) or
  a game (class `gamescope*`, `steam_app_N`, `hl_linux`, `*.exe`, or `steam` with a title starting "Steam Big
  Picture"; `is_game` in phone-shell.py, the same list as shell/rotate.py), there is no status bar, no pill
  and no nav bar zone, so the app fills the screen. The first swipe from an edge (bottom, top or left,
  14 px of travel, `REVEAL_PX`) only shows the pill and the status bar (on the overlay layer, zone 0, so the
  app is not resized) with a tick; a second swipe within 4 s (`REVEAL_S`) goes home, opens the switcher,
  sends Back or pulls the shade as usual. They hide again by themselves (one one-shot timer, held while a
  finger is down or the shade is open). Journal: `reveal: bars shown over <class>`. `Shell.immersive`,
  `reveal`, `conceal` in phone-shell.py. One swipe out, bars hidden or not: the swipe that shows the bar
  carries on; past 40% of the screen height it goes home at the lift (`ESC_HOME_FRAC`, journal `way out: long
  swipe from the hidden bar, home`), held still for `PAUSE_MS` past `PAUSE_FRAC` it opens the switcher. The
  thresholds use the current height (450 px sideways). Over a Steam game the touch bridge passes edge touches
  from a wider strip and acts itself when the shell did not (docs/STEAM.md, "Getting out").
- Power key: locks and turns the screen off (`bin/power-key`). Presses are taken one at a time (`flock` on
  `$XDG_RUNTIME_DIR/phone-power-lock`, also for `wake` and `sleep`): a second press within the first one's 0.3 s
  wait also saw the screen on, so both locked and the phone ended in AOD; now it wakes (lockprobe.sh double).
- Power menu (2026-11-06, `shell/powermenu.mjs`, `ui/powermenu.js`): hold the power key with the screen
  on. Let go between 0.5 and 1.2 s: the voice assistant, as before (started at the release now). Hold on to 1.2 s: the
  power menu on the overlay page, above any app: Power off, Restart, Emergency, Cancel. Power off and Restart ask for a
  second tap within 3 s; then a black "Powering off" screen and `systemctl poweroff|reboot` through logind as the
  session's user (phone-sudo still refuses both to agents). Emergency says plainly that there is no SIM, shows the last
  position (Locate asks the GPS) and has the flashlight. Only a finger opens it: the server opens it only while it reads
  the key down itself (`evtest --query` on `pmic_pwrkey`, and only a device whose sysfs path is not under
  `/devices/virtual`, so a uinput device with that name does not count), and a power action needs that opening's one-time
  nonce (60 s). The nonce is not on the event stream: the overlay page asks for it (`POST /api/system/power-menu/nonce`)
  when the `power-menu {open}` event comes; it is handed out once per opening, and to the overlay and shell pages only
  once server.mjs passes the caller kind (security review #68). Closes by itself after 30 s, on the lock, Cancel or a tap outside. Not on the lock screen
  yet (the session lock is above the overlay; lock.html can load `powermenu.js` and pass it its events). Journal:
  `power menu: opened by the power key | closed | poweroff | restart`.
- Notification sounds and vibrations (2026-11-07, `shell/sounds.mjs`, notifyd.py `alert_out`, hapticd.py):
  six tones of our own (`theme/sounds/*.wav`, made by make-tones.py: Chime, Glass, Pop, Note, Ping, Bloom; peak -9 dBFS)
  and six vibrations (Default, Quick, Pulse, Heartbeat, Rapid, Long). Settings > Notifications > Sound and Vibration set
  the defaults; each app's page has its own (Default follows them). The sheets play an option on a tap and save on Done
  (choice.js `preview`). phone-notifyd plays the tone with `pw-play` (media role Notification) when the notification
  would vibrate or pop up, never with the output muted or the ringer on Vibrate or Silent (the Sound tile, Settings > Sound), in Do not disturb, for an app set to Silent,
  for a transient or replaced one, and at most once in 1.5 s.
- Live activities (2026-11-06, `shell/activities.mjs`, `ui/livepill.js`): one list of what is going on now:
  a call, running timers, Quick Share transfers, what is playing (`GET /api/activities`, event `activities`,
  `$XDG_RUNTIME_DIR/phone-live-activity`, not phone-activity, the last-activity time idled reads). The home status bar shows one pill beside the clock: a timer's countdown
  (orange), a transfer's ring and percent (blue), else the music's title; a call keeps its green pill. The bar over apps
  (phone-shell.py `sync_act`) shows a timer's countdown or a transfer's percent. The lock screen has an activities card
  (passcode lane, lock.js): countdown with Pause or Resume and Cancel, transfer progress. Timers come from alarms.json
  (inotify), the rest from events; the countdowns tick once a second only while one shows. Nothing polls.
- Wi-Fi extras (2026-11-06, `shell/wifiplus.mjs`, `ui/settings-wifi.js`, `ui/qr.js`): captive portals are found
  by fetching GNOME's connectivity check 2 s after `nmcli monitor` reports a connection (a redirect or another page means
  a sign-in page), then a notification "Sign in to <network>" and a Sign in row at the top of Settings > Wi-Fi, which
  opens the page in the browser; while a portal is up it is checked every 20 s for 15 minutes, never otherwise. Share
  (on the network in use) asks for the passcode, then shows a QR code (ui/qr.js, a small encoder: byte mode, level M,
  versions 1 to 10; checked against OpenCV's decoder, also from a harness screenshot) and the password behind Show.
  Other network joins a hidden one. Photos' Live Text offers "Join Wi-Fi <name>" for a `WIFI:` code in a photo.
- Privacy indicators (2026-11-06, `shell/privacy.mjs`, `shell/camwatch.py`): which app uses a camera or the
  microphone is tracked and logged (`$XDG_RUNTIME_DIR/phone-privacy`, `privacy` in `/api/status` and the `privacy` event,
  Settings > Privacy). No dots in the status bars (home, lock row, the native bar over apps) since 2026-11-08 (owner);
  the green and orange dots there were removed. Microphone: PipeWire capture streams, read when `pactl subscribe` reports a source-output change; the
  wake word listener (`phone-wake`) and capture of a sink do not count. Neither is taken on a stream's word: `phone-wake`, `phone-recorder` and `phone-dictation` count as ours only for a pw-record, pw-cat or
  parec this server started, and a sink capture is left out only when the source it reads is a monitor source. Camera: who holds `/dev/video*` and
  `/dev/media*`, read from /proc when camwatch.py's inotify sees an open or close; when PipeWire holds them, its running
  video capture streams (pw-dump) name the app. Every use is logged (`~/.local/share/phone/privacy-log.json`, 200 at
  most) and listed in Settings > Privacy with what is in use now. Nothing polls; both watchers block until a change.
- OLED burn-in: static things move 1 px (3 panel px native, 1 CSS px on the page) in a 9-step loop, one
  step every 2 minutes: the app status bar contents and the nav pill (`BURN_STEPS` in phone-shell.py,
  applied from the status bar's 15 s tick), the home `#statusbar` and pills (`burnShift` in app.js, from the
  minute clock). The always-on view moves up to 8 px each minute (`renderAod`). Over a full screen app or game
  the bars are hidden until a first edge swipe (see Full screen apps and games), so nothing static is left there. The status bar tick stops while the screen
  is off or in AOD. Panel refresh (Settings > Display > Burn-in, `PanelRefresh` in phone-shell.py, state in
  `~/.local/share/phone/panel-refresh.json`): opt-in, default off. The panel driver has no compensation
  command (stock DT checked), so it only evens out the look: a full-screen pattern lights the less worn
  part (Darker bars: the middle; Lighter bars: the two bar bands, soft 8 px edges) at 50% brightness for
  30 minutes, plugged in only, when the screen goes off and the last run is over 20 h old, or from Run now.
  "Grey test screen" shows flat 50% grey for up to 5 minutes. Any touch, the power key or unplugging stops
  it; it holds an idle and sleep inhibitor (`who=phone-panel-refresh`) while it runs. Journal: `panel refresh: start|stop`.

## Lock screen, status bar, home screen (app.js)

**Since 2026-10-27 the lock screen is a Wayland session lock**: `shell/phone-locker.py` (unit `phone-locker`) shows `ui/lock.html` + `ui/lock.js`, a copy of the lock part of app.js, on an ext-session-lock surface, and the PIN is checked by PAM through the server. The notes below describe the home page's own `#lock`, which stays behind it as the fallback and keeps the `bin/power-key` and `bin/aod` handshakes working; the PIN, hide-content and fingerprint parts live in lock.js. Design, recovery and the policy: docs/SECURITY.md. When you change the lock look in app.js, change lock.js and style.css (shared) too.

- Lock (`#lock`): a ringing alarm or timer card (`lockAlarm()`, from `ringing` in `GET /api/alarms` and the `alarm` event) with Snooze (alarms only) and Stop above the notifications, no unlock needed; clock and date, up to four notifications from `GET /api/notifications` (icon: `/theme/` and `/apps/` paths load as they are, agent `.svg` logos as a mask, other names through `/api/notifications/icon`; fetched when the lock
  appears and after notification events; an app with Show on lock screen off shows only its name and
  "Notification"), a charging line from `/api/status`, media buttons from `GET /api/controls` (`media`; polled every
  10 s only while something plays and the lock is visible). Swipe up follows the finger; on release the finger
  velocity feeds a spring that carries the screen off the top or settles it back. `POST /api/seen` goes out when the
  swipe commits, not when the spring rests, and a 1.2 s timer ends the fly-off if frames stop; a failed request is
  retried 5 times, 1 s apart (a page with no frames never unlocked). The page tells phone-shell.py
  when the lock shows or hides (host message `{op:"lock"}`): while the lock is up on the home workspace the pill bar
  stays a ghost with no input (no keyboard bar, back edges or native status bar), so a swipe from the very bottom
  reaches the lock screen, and the overlay page gets the same state (`__tray.locked`), so a missed event cannot keep
  the trays shut. Journal: `lock screen: shown|hidden` (phone-shell). Boot policy: with a PIN the phone comes up
  locked; without one it comes up unlocked and the first screen wake shows the lock screen, which the swipe clears. With a PIN (Settings > Security) the swipe shows a keypad instead; wrong PIN: error haptic and a shake,
  30 s pause after 5 misses. The PIN is a salted SHA-256 hash (`salt:pin`) kept through `GET/POST /api/ui-settings`
  (`{pin:{salt,hash,len}}`), or in localStorage key `pin` when that route is absent. With a PIN set, `unlock` events from
  the server are ignored; only the keypad unlocks, and it sends the PIN with `POST /api/seen`, which the server checks too.
  Across a `phone-server` restart the page keeps its own copy of the lock (2026-10-21; `lockAfterRestart` in app.js,
  `lockServer` in sessionStorage): with its lock screen up, a restarted server that says unlocked although nobody unlocked it
  since it started is locked again (`POST /api/lock {"restore":true}`); docs/API.md, "Lock screen".
  The same sessionStorage key keeps the lock across a reload of the page (lock-wall lane, 2026-10-22): an inline script in
  index.html sets `html.boot-lock`, which shows `#lock` from the first paint, app.js takes it over (`bootLock`) and hides it
  if the first status read says unlocked (before, a reload under the lit lock screen showed the Agents page and the
  composer's draft for 0.4 s, then slid the lock in). The power key's `lock` event shows the lock with no slide
  (`lockNoSlide`; the screen is going dark), and the unlock's fly-off hides it with none (it is already off the top).
  A new web process (a phone-shell restart) has no sessionStorage: `phone-shell.py` (`home_url`) loads the page with
  `?boot=lock` while the server's flag file `phone-locked` exists and `?boot=dark` while `phone-screen` says off or aod,
  index.html reads both and app.js drops the query (page2 lane). Before, a restart under the lock showed
  the home screen until the first status read. A page loaded in the dark gets no frames on the panel until the
  wake (its DOM is complete in the dark, but what the panel shows at the wake is its first paint), so the wake after a
  reload in the dark showed that first paint for about 4 frames of Hyprland's fade in: plain --bg, no wallpaper still,
  notifications or status bar, and the minute of the reload. Locked and dark, index.html now also sets
  `html.boot-veil` (style.css: a black `body::after` over everything), and app.js removes it once the appearance and the
  first status read are in plus 300 ms (3 s at most), still in the dark: the wake shows black, then the whole lock
  screen (`tools/perf/lk3probe.sh reload`: the first lock frame 0.27 to 0.30 s after the panel came on, as before, with
  no partial frames before it; lock3 lane, 2026-10-22).
  Unlock motion: the lock follows the finger, then a spring; the live wallpaper stays on the still frame the lock
  showed and starts its unlock moment once the lock is gone (docs/THEMES.md, "Live wallpapers").
  Forgot it: docs/RECIPES.md, "Reset a forgotten lock PIN" and docs/SECURITY.md.
- While locked the server refuses (HTTP 423) every route that would open or show an app or a view behind the lock
  screen (navigate, open, window focus, switcher, trays, notification open and actions, camera); alarms, media, volume
  and the power key keep working. List and details: docs/API.md, "Lock screen". Check: `sh ~/phone/shell/test/lock-guard.sh`.
- Status bar: Do Not Disturb moon, cellular bars (only when the modem runs; dim without a SIM), Wi-Fi arcs
  by signal (`/api/status`), battery percent and a battery with a bolt while charging. No Bluetooth icon (2026-11-07: iPhones and Pixels leave it out; the control center shows it), here, on the lock screen and in
  phone-shell.py's native bar. The percent has the clock's size and weight (15 px, 500); its line box stays 16.8 px
  (`.sb-right .pct`), because the lock screen's header has no height of its own and that row places the date, clock
  and cards under it. Refreshed every 30 s while the
  page is visible and on `controls` and notification events; markup is rewritten only when it changed.
- Polling pauses while the page is hidden or the screen is off. `bin/power-key` posts `/api/lock` when it turns
  the screen off (the page sets `screenOff`) and `POST /api/navigate {"view":"lock"}` when it turns it on (sent in the background just before `hypr dpms on`, which
  returns only about 0.5 s after the panel lit: after a suspend the page's minute timer has not fired yet, since
  CLOCK_MONOTONIC stops in suspend, and the navigate after the panel let the fade in show the old minute, recorded with `lk3probe.sh suspend`); any touch
  also wakes it. `screenOff` is kept in sessionStorage (`phone-dark`, and `?boot=dark` above), so a page reloaded in the
  dark stays quiet: it started as if lit and polled every 30 s. The clock is one timeout aligned to the next minute; the session timer ticks only while a turn runs.
- Always-on display (Settings > Display, `aod`): with it on, `bin/power-key` runs `bin/aod on` instead of `dpms off`.
  The panel stays lit at the lowest usable brightness, `hypr home` goes first, and `POST /api/lock {"aod":true}` makes
  the page show `#aod` (z-index 9000, pure black, grey date, thin clock, battery with charging, one circle per app with
  notifications) above the lock screen. It counts as screen off (`pausePolling`); the only work is the minute-aligned
  `tickClock` (redraw plus a few px of burn-in shift) and a redraw when the notification list changes. Battery is
  re-read every fifth minute. Touches under it are ignored by the page; the power key or a tap runs `navigate lock`, which
  swaps in the lock screen, then `bin/aod off` restores brightness. With "Sleep when screen is off" also on, AOD lasts
  `aodMinutes` (settings.json, default 1 since 2026-10-17) on the battery, then becomes the normal screen off plus suspend.
  On a charger it stays until the screen wakes or the charger comes out (aodfix 2026-11-18, docs/POWER.md). No RTC wake each minute.
  Brightness and frames (lock3 lane, 2026-10-22): the page tells phone-shell when the frame with the
  AOD view or, at a wake from it, the lock screen has gone out (`tellHostDrawn`: two rAFs after the change, host message
  `{op:"lock-drawn", v:"aod"|"lock"}`, written to `$XDG_RUNTIME_DIR/phone-lock-drawn`). `bin/aod on` sets the panel to 0
  first and the AOD level only once `aod` is there (at most about 0.3 s); before, the AOD level came first and the home
  screen showed at it for 100 to 130 ms before the AOD view, and with an app in front 420 ms of the app, the crossfade
  and the unlocked home screen. The wake from AOD waits for `lock` the same way instead of a fixed 0.15 s. `aod timeout`
  and `bin/power-key`'s screen off without AOD also go to 0 before the lock event (the page swaps the AOD view for the
  lock screen, or `hypr home` brings the home screen from under an app, and both showed through Hyprland's 200 ms fade
  out) and give the level back once the panel is off. Checks: `port/tools/perf/lk3probe.sh` (recordings with a
  brightness log).
  Waking from suspend goes through the power key as before.
- Tap to wake (`tapToWake`, default on): `TapWake` in `phone-shell.py`. `bin/power-key` and `bin/aod` write
  `on`, `aod` or `off` to `$XDG_RUNTIME_DIR/phone-screen`; a Gio file monitor opens the touchscreen (python-evdev, no
  grab) only for `off` and `aod`, closes it for `on`. On `aod` a single tap wakes; on `off` a single tap too since 2026-10-29 (owner: a tap on the dark screen did nothing; `tapToWakeTaps` 1, Settings > Display > Wake with), or a double tap with `tapToWakeTaps` 2. In system suspend only the touch chip's own double tap gesture wakes (the driver arms gesture mask bit 0, DTAP), so on battery a single tap works for the first seconds after the screen goes off and a double tap after that. A
  tap moves under 40 px; each tap of a double tap lasts under 300 ms and its second down comes within 450 ms of the
  first down and within 150 px; a single tap (AOD, or one-tap mode) may last up to 700 ms. A finger that lands at the
  same x or y as the slot's last touch gets no position event from the kernel (it drops repeats): `DoubleTap` keeps
  each slot's last position for that. It runs `bin/power-key wake`, which wakes only from
  AOD or dpms off. The proximity sensor (claimed only around taps) vetoes a tap from a pocket: a near reading waits up
  to 0.7 s for far (the hand over the sensor at the top), still near after that is a pocket. A `KEY_WAKEUP` from the
  touch driver (its own gesture, only after suspend with `wakeup-source`) wakes the same way. Journal: one line
  per wake or pocket refusal ("tap to wake: tap on the always-on view, waking (proximity far, ...)"), and when the
  screen comes back on one line for the dark spell ("tap to wake: dark 312 s: 4 touches, 2 taps, ... not a tap:
  1 long; 1 wakes, 0 pocket"). `journalctl --user -u phone-shell | grep "tap to wake"` says what each try did. Fixed 2026-11-14: a tap that waited on the proximity sensor while the screen came on left `near_since` set, and every later tap was dropped as "already waiting" without a log line until phone-shell restarted (journal: dark spells with taps and 0 wakes); `stop()` clears it now, and a tap dropped within 1.5 s of a wake is logged. A finger held 80 ms (`SENSOR_HOLD_S`) on the fingerprint sensor
  (`SENSOR_BOX`, panel 390..690 x 2020..2340) on the dark or always-on screen wakes at once, without waiting for a lift
  (2026-11-14, fingerprint from AOD): the lock page then starts the capture for that finger (`lock-fp.js`, SECURITY.md).
- Apps pages: fixed 4 column grid, no scrolling. Grid math (`measure()`): column width colW = (W - 2 padX) / 4 with padX 22u, each tile is exactly one column wide with the 60 px icon centered, so icon centers are colW apart and both side margins are equal; labels are one centered line as wide as the column (ellipsis). Rows: cell height 68u + 15t, row count = what fits between padT and padB 12u (gap at least 18u; padT = 50u on every page), then one row gap (at most 38u) shared by every row of the page. Widgets are grid items since #79 (docs/WIDGETS.md): each covers a block of cells (small 2x2, medium 4x2, large 4x4, `shell/ui/widgetsize.js`) and the gaps between them (`putWidget`: a CSS grid-area span), so every page has the same rows (before #79 Apps 1 had fewer, `cap0`, under a widget band above its grid; `rows2`, `padT2` and `gap2` are kept equal to Apps 1's for their readers). The model (homeedit.js `s.widgets`, `{id, type, size, p, row, col}`) treats covered cells as blocked: placeAt, nextFree, the flow, the spill and the ghosts skip them, so icons reflow around a widget; widgets never overlap and a page with one is not empty. Saved cells keep their index (row and column). The drag maths use the page's metrics (`geo(p)` in `slotXY`, `dndCell`, the drop target). The drag and drop slot maths (`slotXY`, `dndFrame`) use the same colW, cell height and gap. No pinch zoom: viewport meta `maximum-scale=1, user-scalable=no`, `touch-action: pan-x pan-y` on html and body, and the WebKit gesture events are cancelled. Rows are computed from the pager height at the current UI and text scale
  (`measure()` in app.js). Positioned cells (homeedit lane, 2026-10-19): every app or folder sits in one cell (row, column)
  and empty cells stay empty, like iOS 18 and Android; nothing packs the grid. The model is `shell/ui/homeedit.js` (pure
  data; `node shell/test/homeedit.test.mjs` runs random moves, folders, hides, row changes, installs and reloads and checks
  that every app is in exactly one place). Tiles are placed with `grid-area`. No "+" / "Add site" tile (owner 2026-10-21;
  web apps come from the browser's menu > Add to Home screen; the old sheet stays as `window.__addSite()`). Empty pages are removed when edit mode ends.
  Dock (2026-10-21, iOS style): up to 4 apps (`HM.DOCK_MAX`), no labels, packed and centered, in `#dock` (index.html, inside
  `#bottom` between the page dots and the home bar) on a frosted pane: a tint over `--wall-soft` (the wallpaper customize.js
  blurred once, `background-attachment: fixed`), the glass rim and shadow with Glass on; no live backdrop blur. It is outside
  the pager, so it stays still while the Apps pages swipe, and the pager is shorter by `--dock-h` (84u), so `measure()` gives
  one row less and no row sits under it. On the App Library it fades out with the pager position (`dockFade` from
  `placePages`, opacity only, written only when it changes, as the currentTime of a paused Web Animation so the compositor
  applies it: written as `style.opacity` every step repainted the whole dock, 18 to 20 dock paints per swipe;
  now 1. It stays between 0.001 and 0.999: at 0 WebKit paints nothing for the layer, and at 1 the finished animation
  leaves the compositor, so each drag between the last Apps page and the App Library repainted the whole dock layer (360x148 with its shadow)
  as it left or reached either end. Under 2% the same animation moves it a screen width to the right (a
  transform keyframe), so on the App Library touches there reach what is under it: the `#dock.off` class with
  `pointer-events: none` it replaced repainted the dock once per swipe as the fade crossed 0.5. The harness takes its App Library shot with `animations: "allow"`, since Playwright's "disabled" finishes that
  animation at full opacity); it hides with
  the keyboard (`.kb`). The dock's tiles are the grid's tile buttons (`renderDock`); the pager's gesture handlers are bound to
  `#dock` too, so tap launch (same `launch()` and motion-prep), the long press menu, edit mode badges and wiggle work there,
  and a sideways swipe on it pages. Drag: an icon whose centre is over the dock previews its slot there after 90 ms
  (`dockHit`, `dndDockPreview`); dragging a dock icon up onto the grid moves it back to a cell; a full dock or a folder is
  refused (the icon goes back to its last preview). An app in the dock is in no cell (`HM.check`). Saved as `dock` in the
  layout. A layout saved before the dock gets one at load (`HM.load`): the apps of Apps 1's last used row when that row was
  the grid's bottom row (`fullRows`, the row count without the dock) or no longer fits, else `DOCK_DEFAULTS` (Camera,
  Browser, Files, Settings) that sit in a cell; the page saves the result once (`homeEdit.log` "dock migrated"). On the
  owner's phone that row was Camera, Settings, X, Browser. New apps go to the cell after the last icon (a new page
  when the last page is full). When the row count changes (display size, Show app names) the saved layout is placed again
  with cells kept by row and column; cells past the last row go to a free cell of their page, else to a new page after it.
  Only an edit saves, so going back to the old row count shows the old layout. Layout: `GET /api/apps/layout` ->
  `{order, pages?, cols?, folders, hidden, dock?}`, `POST /api/apps/layout {order, pages, cols, rows, folders, hidden, dock}` (stored as
  `appsOrder`, `appsPages`, `appsFolders`, `appsHidden`, `appsDock` in settings.json; `dock` is absent until the page saves one; `pages` is one array of cells per page, key or
  null, 4 columns, trailing nulls cut; key is an appKey or `folder:<id>`; appKey is `builtin:<target>`, the manifest id, or
  `desktop:<id>`). A layout without `pages` (old format, or a POST without them) flows `order` into the cells, which is what
  the old grid showed. Every drop is one POST of the whole layout, sent in order (a save asked for while one is on its way
  goes when it is back); nothing is saved while the app list failed to load. The server writes settings.json atomically
  (temp file, fsync, rename; `saveSettings()` in util.mjs) and keeps the last 10 layouts: `POST /api/apps/layout {"undo":true}`
  puts the previous one back and the page reloads it. The page's own saves carry `from: "home"`; a change from anyone else
  (an agent, a script) sends `reload` with path `apps/layout`, so the page reads it again. An app the saved layout has but `GET /api/apps` does not list right now (an update rewriting its desktop file, Waydroid not up, a slow rescan) keeps its place (2026-10-21): homeedit.js holds it as a ghost (its cell, dock slot, folder, also a folder whose apps are all missing, or hidden), draws nothing there and writes it back on every save with `missing: {key: first missed}`; it comes back in place, or in the nearest free cell of its page when an icon took its cell. After a week missing it is forgotten, and Uninstall forgets it at once. Long press an icon (400 ms, `HOLD_MS`, press haptic) lifts it and shows the menu:
  Edit home screen, App info, Remove from home screen, and Uninstall where the phone can uninstall it (`uninstallKind()`: web apps,
  apps in `apps/`, Waydroid apps, Flatpaks; `POST /api/apps/remove {id}`, a Flatpak goes through `flatpak uninstall --user`).
  Pacman apps, built-in tiles and Steam game shortcuts can only be removed from the home screen. Remove from home screen hides the icon
  (`hidden` in the layout); search still finds the app, and the App Library (every installed app, hidden ones too) puts it back with its long press menu, "Add to home screen" (the edit mode "Hidden N" pill was removed 2026-11-08, owner).
  The hold survives finger wobble up to 12 px (`HOLD_SLOP`); a sideways move of 10 px (page swipe) or any larger move cancels
  it. A finger that catches settling pages can still long press: the pages jump to the nearest page and the icon under the
  finger gets its menu (`holdCaught()`). With the menu open, moving over 16 px drags the icon (clone in a fixed
  layer that follows the finger 1:1, scaled 1.1 with a shadow; document capture listeners follow the finger, `follow()`).
  The placeholder sits in the cell the icon will land in. Resting on an empty cell (60 ms) moves it there and nothing else
  moves; resting on the edge of an occupied cell (180 ms) shifts the icons between it and the nearest empty cell of the page
  one step (a plain reorder when that cell is where the icon came from; a full page pushes its last icon to the next page).
  Each preview is computed from the layout without the dragged icon, so shifts never pile up. Holding at the left or right
  edge (30 px) for 500 ms flips the page, staying there flips again every 900 ms; past the last page a new empty page
  appears (one at a time). Letting go drops in the cell under the icon at once. While an icon is lifted the page calls
  preventDefault on touchmove: otherwise WebKitGTK's own touch gestures took the finger (pointercancel mid drag) after a
  rest. `GET /api/ui-text` has `homeEdit` (editing, drag, folder, layoutOk, pages, rows (Apps 1), rows2 (Apps 2 and later), and `log`: the last 8 edit mode
  changes and drag starts and ends with their cause) for checking this on the phone. Long press on an empty spot of an Apps page (480 ms) enters edit mode with one row of pills at the
  top (owner 2026-10-19: no customize sheet on long press; 2026-11-18: exactly three options): Wallpaper, Home screen, Widgets, then
  Done (`#editbar` in app.js `editBarInit`; with a large text size the row wraps). Wallpaper opens Settings > Appearance > Wallpaper,
  Home screen opens Settings > Appearance > Home screen (icon style, app names, shape, size, columns), so both ways in show
  the same controls; Widgets opens the widget gallery sheet (every widget on offer with a button per size it declares; a
  pick puts it at the top of the page on screen and the icons move down, `addWidgetNow`). In edit mode a widget wiggles with
  a minus badge (`.wrm`, asks, then removes it) and a size handle (`.wsz`, the sizes it declares, `widgetSizeSheet`; none
  when it has one size); a 200 ms hold lifts it (`dndBeginWidget`): it snaps by its top left corner to the nearest place
  that fits (not over another widget; `HM.placeWidget`), the icons it covers move on, a hold at the screen edge turns the
  page. Out of edit mode a hold opens its menu (Edit home screen, its other sizes, Remove widget; `openWidgetMenu`).
  Every widget change is a layout save (POST /api/apps/layout `widgets`). The gaps between the pills are Home (a tap there ends edit mode).
  The controls stay after the finger lifts: WebKitGTK sends an emulated mouse press and release about 20 ms after the lift,
  which is not taken as a tap on empty space (`heldUpAt`, 450 ms). In edit mode every icon has a minus badge
  (26 px, 44 px hit area, `.rm-badge`, no transition); a tap opens one sheet: Uninstall (when possible), Remove from home screen, Cancel. Menu labels are sentence case (docs/APP-DESIGN.md; "Edit Home Screen" until 2026-11-06).
  Edit mode cost (2026-10-22, phone at 120 Hz): every wiggling icon is a layer of its own, so entering
  creates and paints them all in one go. The classes are on `#track`, `#dock` and the open folder's `.fo-wrap` (a class
  on `<html>` restyled the whole document), the badges have no transition (a fading badge was a layer of its own for
  200 ms, one per icon of every page), and the pages start their wiggle one per frame (`wigPages`, `.page.wig`: the page
  on screen first): the enter's longest frame went from 25 to 99 ms (median about 44) to 19 to 37 (median about 28, one
  64 in 6), the exit's median from about 24 to about 17 ms. Since then: only a
  tile's own icon wiggles (`.app > .app-icon`; the 3x3 mini icons of a folder preview are `.app-icon` too, wiggled inside
  the wiggling folder as layers of their own and two of them repainted every 150 to 300 ms, the press, lift, merge and
  folder-open rules take `>` as well), and the pages off screen start 300 ms later (`WIG_LATER_MS`; a page swiped or
  flipped to before then starts at once, `wigNear`): in the Timeline the next page's icons left the second frame of the
  enter (A/B with the old timing, 7 rounds each, flipprobe: 5 against 13 compositor frames over 18 ms). About 45 layers
  were then still created and painted in the first frame (per icon the icon, its badge, which overlaps the animated icon,
  and the tile), and the frame after it, which composites them, was the longest. Since then the
  page on screen and the dock start over three frames: every other tile of the page (`.page.wig1`, `:nth-child(odd)`),
  the rest (`.wig`), then the dock (`#dock.wig`). Enter's longest frame (edp-enter.sh, 12 rounds each): 18 to 52 ms,
  median 30, before; 13 to 23, median 17.5, after. Tried and dropped: the wiggle on the whole tile (`.app`) and the
  badge moved into the icon (83 and 92 layers instead of 103, backing 4.5 against 6.2 MB) made the second frame 27 to
  67 ms; a permanent layer on the weather widget and the edit bar did not stop their paints at the enter; tiles that are
  not stacking contexts (`position: relative` instead of `contain: layout`, the icon at z-index 1, the widget at auto)
  made 35 layers instead of 45 but painted the same rects (WebKit takes a rotating layer's bounds as those of a full
  turn, about 85 px across, so every later tile overlapped its neighbour) and gave no frame gain in 8 A/B rounds. The folder merge target
  stops wiggling and swells (`:not(.merge)`; before, its wiggle won over the swell in edit mode, so no drag ever showed it).
  The wiggle itself runs on the compositor (no style, layout or paint per frame in the WebKit Timeline).
  Leaving edit mode stops the wiggle in parts too, the reverse of the start (sweep lane, 2026-10-22): half the page on
  screen (`.wig` off, `.wig1` keeps every other tile), its other half, the dock, then the other pages nearest first, one
  per frame, and `#track` and `#dock` lose `.editing` last (`wigPages(false)`). Taking the classes off at once dropped
  every icon and badge layer of every page in one frame: the exit's longest frame was 21 to 33 ms in 5 of 5 exits, now
  15 to 18 ms with no frame over 18 ms in 6 exits by Done (`port/tools/perf/sweep.sh edit`).
  Drag: the newest finger position waits 3.5 ms on average (9 at most) for the frame that draws it; the drop settle and an
  edge flip, also to a new page, ran with no frame over 25 ms in clean runs. Remeasured by the home3 lane (2026-10-22, `port/tools/perf/editprobe.sh`, no inspector needed, 3 rounds): a drag across two cells and back 226 frames,  longest 10 to 14 ms, lag 4.0 to 4.6 ms (8 at most); a flip to Apps 2 and back, longest drag frame 16 to 22 ms, flip 11 ms  forward and 17 to 19 ms back to Apps 1, drop 9 to 18 ms. In the Timeline the longest are the lift (the clone appended to  `<body>` repaints two full screen layers, 360x804, plus the icon; a ready made container layer for it was tried by the  edit-dock lane with no frame gain) and the reorder preview (one layout and the shifted tiles' paints).
  `/api/ui-text` motionHome has `editOn`,
  `editOff`, `drag` (with `lagMs`, `lagMaxMs`), `dragFlip` and `drop`.
  Mac test kit (stub server and CDP touch driver): the maintainer's unpublished notes. After a drop the grid stays in edit mode
  (wiggle, Done pill) until Done, a tap on empty space, edge back or the home gesture; taps do not launch apps in edit
  mode. Opening an app grows a screen-sized ghost from the icon (transform and opacity).
- Home widgets (on the grid since #79: weather, clock, battery and apps' own; edit mode > Widgets): with Liquid Glass on, each card is frosted
  with the blurred wallpaper under a tint of `--surface`. The tint is per card (`--hw-tint`, customize.js
  `setWidgetTint`, labels.js `plateTint`): 30% over a dark wallpaper, more over a bright one, until the
  card's text has 4.5:1 and its secondary lines (drawn as the text at 74%) 3:1. Set on wallpaper, theme and layout
  changes, never per frame. `node shell/test/labels.test.mjs` checks it.
- Screenshots: power + volume up (iOS) or power + volume down, either key first, runs `bin/screenshot` (grim to
  `~/Pictures/Screenshots/Screenshot_<time>.png`, the camera roll; click haptic; an iOS style thumbnail in the bottom
  left corner for 5 s: swipe left keeps it, tap opens the editor, long press shares; `shell/ui/capture.js` on the
  overlay page, docs/APPS.md Screenshots). Both volume keys run `bin/vol-key up|down`; it and `bin/power-key` share
  timestamps in `$XDG_RUNTIME_DIR` (`phone-volkey-ts`, `phone-power-ts`). A first volume press waits 0.18 s before it
  changes the volume, so a chord never moves the volume, shows the HUD or locks; repeats of a held key do not wait,
  and for 2 s after a shot the volume keys do nothing. Only with the screen lit (never in AOD or off).

## Lock screen editor (`ui/lockedit.js`)

Touch and hold anywhere on the lock screen. The lock shrinks into a card over a dark backdrop: the live lock with its
real clock, date, widgets and corner shortcuts.

- Swipe the card sideways for the next clock style (`ui/lockpicker.js`; styles in `clocks.js`/`clocks.css`, layouts
  in `locklayouts.css`).
- Tap the clock for its style, colour, weight and position, the widget row for its widgets, and a corner for its
  shortcut or None. The corner circles stay hidden until a shortcut is set.
- Wallpaper goes to Settings > Wallpaper after the unlock.
- The top bar (Cancel / "Lock screen" / Done) sits below the status bar, clear of the selfie camera.
- Cancel puts everything back. Done asks for the passcode while the phone stays locked (the server checks it without
  unlocking, `server.mjs` `lockKeysIn`) and saves everything in one `POST /api/appearance`
  (`shell/lockstyle.mjs`, `lockcorners.mjs`), which keeps it in settings.json across reboots.
- Motion: only the moving layers are transformed, never a full-screen layer that fades while it moves. With Reduce
  motion the edit view just appears.

Tests: `shell/test/lockpicker`, `lock-setup`, `lockcam`, `lockcorners`, `lockeditsave`, `lockpalette`, `lockstyle`
(52 pass on the #46 branch). On the phone (2026-12-04): the editor opens with its top bar clear of the camera hole and
cancels cleanly. Unverified: the picker's fling, snap and haptic feel by hand.

The lock screen's media cards share `ui/mediacard.js` with the drawer and control center; see "Notifications,
banners and trays" and docs/API.md.

## Home folders (app.js, "folders")

Drag an icon onto the middle of another icon (or a folder) and hold 400 ms (`MERGE_MS`): the target swells (`.merge`), dropping makes a folder
named from the apps' categories (`categoryOf()`: freedesktop `Categories` from `/api/apps` `categories`, kind, source) or adds to it.
The hit test in `dndFrame()` uses the lifted icon's centre, not the finger (the finger holds the icon wherever it grabbed it). Entering
the merge zone takes an ellipse of 24u by 32u around the target icon's centre (`MERGE_IN_X/Y`), leaving takes 36u by 46u (`MERGE_OUT_X/Y`),
and a release up to 150 ms after the icon slid off an armed target still merges. Staying on an armed folder 650 ms more
(`SPRING_MS`) opens it with the icon inside, and the same finger goes on dragging it in the panel (spring loaded, iOS). A folder
tile shows a 3x3 preview. Tap opens the panel (grows from the tile, 4 columns, up to 4 rows a page, more apps make more pages:
swipe sideways, dots under the panel; up to 500 apps, `HM.FOLDER_MAX`, also the server's limit). A page's icons are built when
it is first shown. The title is an input (rename). Inside: tap launches (not in edit mode), 350 ms hold lifts an icon (edit mode)
and it reorders; holding it at the panel's side for 500 ms flips the folder page; dragging it out of the panel closes the folder
and hands the drag to the home grid (no cell until it rests on one). A folder keeps one app and goes when its last app leaves
(iOS). Long press on a folder:
Open, Rename, Remove folder (apps return to the grid). Back, home and the pill close the panel first. Test without the phone: serve `shell/ui` with a stub
server and drive it with Playwright.

## Motion

Settings and chat motion: `shell/ui/settings-motion.js` (springs, rubber band, finger speed, `glide()`), used by
settings.js and chat.js. app.js hands it `springEasing` and `motionOff` through `createChat`. Presets as [k, c]:
page [230, 29] (response 0.41 s, damping 0.96; push, pop, back swipe), sheet [290, 31] (Settings sheet, picker
sheets, thread view), pop [420, 36] (the More menu), thumb [480, 36] (switch thumbs, CSS `--spring-thumb`). A move
sets the classes for where it ends, then one requestAnimationFrame loop writes inline transform or opacity each
frame, sampled from springEasing's curve, starting from where the element is drawn now, so any move can take over
from one still running; at the end the inline style is cleared. Not CSS transitions or Web Animations: those flash
one frame back at the end in WebKitGTK 2.54 (see Pager) and spring Web Animations ran on the main thread anyway.
Moving things have layers (`will-change`) only while Settings, the thread view or a sheet is up. Touching down on a
root row starts that page's loader and paints it off screen (`prep()`, not for Software update, Wi-Fi, Bluetooth,
Storage, History), and the root summaries refresh after a pop has finished, so no text lays out a moving page. Drags: the sheets follow the finger on their grab bar with a
rubber band above the top (`rubber(x, d) = (1 - 1/(x*0.55/d + 1)) * d`, d 70 px); a release hands the finger
speed to the spring; down past a third of the height or a flick (over 500 px/s) closes. Reduce motion: short
cross fades in place of slides. The thread view stops following new text while a finger is on the list.
`window.__motion` keeps rAF timing of the last moves (`probe()`), shown as `motion` in `GET /api/ui-text`.
Springs: `springEasing(v0, k, c)` in app.js turns a mass-spring into a CSS `linear()` easing, so app launch and web app open run on the compositor with spring physics
(the pager settle is a JS spring instead, see Pager). Only transform and opacity animate. Reduce motion: the OS `prefers-reduced-motion`, or `html[data-rm="1"]`, set from localStorage
`reduceMotion` (`window.setReduceMotion(true)`; the switch is Settings > Appearance > Glass and motion > Reduce motion); CSS transitions are off (`transition: none`; until 2026-11-06 it was `transition-duration: 1ms` on every element, which with the initial `transition-property: all` turned each per-frame transform the JS writes into a CSS transition: under Reduce motion the pager, the lock screen and search stopped following the finger and jumped at the lift), the wiggle stops, `motionOff()` shortens JS springs. Direct manipulation keeps its physics, as on iOS: a pager release settles with the same spring (`setPage(..., finger)`); programmatic page changes are instant. Folders cross fade in place over 150 ms (`RM_FADE`). The switch is mirrored to `appearance.reduceMotion` (`POST /api/appearance {"reduceMotion":true}`, also for agents): the overlay page shortens the tray springs, `phone-shell.py` (class `MotionSetting`, a file monitor on settings.json) turns Hyprland's animations off (`hl.config animations.enabled`) and the back arrow skips its spring and fade. Edit mode (wiggle) ends after 45 s without a touch. Folder close (`closeFolder`) starts every part from where it is drawn, so a close during the open reverses from there (it used to jump to full size first). Motion regressions: the harness's `motionScenario` (tools/harness/run, lib/motion.mjs: per-frame curves of the pager, folder, search, pull-down and lock screen, with Reduce motion off and on); the audit with iOS and Pixel numbers is the maintainer's unpublished notes. A flick that closes the pull-down is a throw, not the spring (overlay.js stepSpring): it starts at the finger's speed and speeds up evenly so the shade is gone in 180 to 400 ms (a 2.4 px/ms flick went to 6.9 px/ms in one frame under the spring; 400, not 340, since 2026-11-17 so a slow flick ends at about 2x its speed, not 3x); a finger can catch it, Reduce motion keeps its short spring. The journal's `tray spring nc close` line ends with `throw v X end Y px/ms` (or `spring v X`) for feel checks.
Spring presets (app.js): `SP_OPEN` (k 420, c 36, ratio 0.88, under 1% overshoot) for things that grow out of an icon (folder panel), `SP_CLOSE` (k 520, c 46, critically damped) for going back into it (folder close, web app close, drag and drop drop and reorder); the long press menu opens with k 600, c 42 and without its live blur until it rests (`.mv`, as the folder panel; the blur cost its first frame 13 ms, 2026-10-22) and closes in 120 ms (shrinks to 85% and fades, scrim fades), instead of vanishing. Press state on icons: 110 ms in to 92% and 80% opacity, 260 ms back with no overshoot. Unlock: no zoom of the pager under the lock (tried: a scale animation at release cost a 95 ms first frame). Lock screen: the layer is made at pointerdown, the drag starts where the slop was crossed, and pulling down gives like a rubber band. Search (search.js): the pull down on an Apps page moves the view with the finger (`pull(dy)`, fade and slide over 160 px) and opens on release past 70 px or a flick (`endPull`), else it goes back.
Measured 2026-10-16 (kernel #89, homeprobe.sh, rAF gaps): pager settle p95 10-13 ms, pager drag p95 11-20 ms (was 23-47), switcher p95 10-12, lock drag and unlock p95 10, web app close p95 25 (was a 76 ms gap); folder open, web app open and search open still have one 110-190 ms main-thread gap at the start (a folder open video shows the compositor animation running through it). flashtest.sh: 0 flash frames.
Frame probes: `mprobe(kind, ms, t0)` records the rAF frames of a motion (frames, first frame delay, longest and p95 gap, frames over 12 ms) into `GET /api/ui-text` `motionHome` for pagerDrag, launch, arrive, webOpen, webClose, folderOpen (with its JS time), folderClose, menu, searchPull, searchOpen, customize, lockDrag, unlock, lockBack. It runs only during a motion (5 s cap). `liveWall` in the same dump is `window.phoneLiveWall()` (the live wallpaper's state, `stillMs`, and its last moment: frames, first frame, longest and p95 gap, frames over 12 ms, gaps). The audit script is port/tools/perf/homeprobe.sh (port repo; the lock, unlock, power key and search pull: lockprobe.sh); wake the screen with `bin/power-key wake` first, since a page the shell thinks is off gets no frames.
Switcher: "Close all" button under two or more cards; a sideways swipe along the home pill focuses the app used last (`quickSwitch()`).
Arrival: while the page is still hidden, `arriveHome()` puts the ghost full screen at once (static), so the first visible frame shows it under Hyprland's 220 ms workspace crossfade instead of plain home with the ghost appearing two frames later; then it shrinks into the icon. Arrival (`arriveHome()` in app.js): when the owner comes back to workspace 1 from a native app, `phone-shell.py` (`set_native(False)`) runs `window.dispatchEvent(new Event('phone-home'))` in the home page. The page is still `document.hidden` at that moment, so `arriveHome()` only sets `arrivePending` and plays on the first visible frame (`visibilitychange`, two rAF later); an animation started while hidden would finish unseen. It shrinks the screen-sized `.launch-ghost` back into the icon that was launched last (rect saved by `launchFx()`, valid 10 minutes, else a plain fade) and settles the pager from scale 1.05 (transform only; never animate opacity on the pager). Skipped with reduce motion, over the lock screen, in AOD or with a web app open. The folder panel dims the home screen with a plain scrim: a live `backdrop-filter` blur raised the p95 frame time from 18 to 26 ms on this GPU, so there is none.
App open and close motion (applaunch, 2026-10-19/20): drawn natively, not by the home page. `shell/motiond.py` (its own process and GTK main thread, started by phone-shell; layer "phone-motion", OVERLAY, no input, unmapped at rest) draws; `shell/motion.py` has the layer (`MotionLayer`), the proxy phone-shell talks to (`LayerProxy`, JSON datagrams on `$XDG_RUNTIME_DIR/phone-motion.sock`, events back on `phone-motion-ev.sock`) and the logic (`MotionController`). Open: at icon touch-down the page sends `motion-prep` (the shell copies the icon's pixels with `grim -g` and maps the layer); the tap sends `launch` with `motion` (icon rect, radius, colour, class); the layer grows the icon into the window rect (iOS-like spring, no overshoot, ~0.5 s) crossfading to the app's last picture (running app) or its colour; `/api/open` carries `delay: 440` (the server thaws a running app at once and switches or starts it at the end of the grow); the layer fades once the app has drawn (running: the workspace event; new: its window, Chromium: its first web colour report, which hides Chromium's grey first frame). Apps inside the page (iframe) use the same layer: the view opens under it with no motion and the page sends `motion-ready` after the frame loaded; their close sends `motion-pageclose` (the shell copies the view and shrinks it into the icon). Close: at pill touch-down the shell copies the app from the screen (`grim -g`, the keyboard included when it is up); a flick switches home instantly under the layer and the picture shrinks onto the real icon (`window.__iconFor(class)` gives its rect: the visible Apps page or the folder tile); a slow drag puts the picture under the finger on the layer from the start (home switched in under it), and at the lift it flies into the icon, grows back into the app, or settles onto the page switcher's first card (`motion-cardrect`). Switcher card taps (`motion-card`), folder and search launches go through the layer as well. The home page never draws these motions: frames the home WebKit view draws around a workspace switch reach the screen late and an older frame is shown again (1 to 8 frames), and any page-drawn zoom that ends with the page going still can do the same; the live wallpaper's `home` moment waits for `phone-motion-done`. The layer must never be shrunk to 1 x 1 at rest (that re-showed an old frame): it is unmapped. Earlier design (2026-10-19 morning, `launchFx` ghost plus an empty launch workspace) is still in app.js as the fallback when the shell has no motion layer (`window.__phoneMotion` unset).
Motion layer fixes (motion lane, 2026-10-22; numbers from `port/tools/perf/motionprobe.sh`, Files and YouTube, 120 Hz):
- Open, the end of the grow (Agent 30's recordings, 2026-11-07): the spring's critically damped tail left the
  card's far edge trailing (20 px at 600 ms, 1 to 2 px until 950 ms) and the wallpaper showed beside it as a strip, on
  the right for icons left of centre. The layer now fills the app's colour beside the card as well as above and below
  it (`do_snapshot`, `below_a`), and the rect lands at p 0.985. The fade-out waits for a calm frame clock (the last 3
  gaps under 1.5x the motion's median, `calm()`, at most `FADE_CALM_MAX` 0.2 s after the ready) and runs on the
  motion's capped time, so the 25 to 33 ms frames of the workspace hand-off no longer step it. With no picture (a
  cold start) the grown icon stays on the app's colour until the layer fades, as Android's splash screen. Terminal
  and D-Bus activatable desktop apps (window class = desktop id: Software, Image Viewer) start at the tap through
  `webapps.launchEarly`, like manifest apps; files.mjs remembers a file that gave no thumbnail for a day
  (`*.none`), so Player's coverless songs no longer run a failing ffmpeg at every start.
- Widgets open their app (owner 2026-11-07): a tap on the weather widget opens Weather at the
  phone's place (`#place=here`), the clock Clock, the battery Settings > Battery (`WIDGET_TAP` and `widgetTaps` in
  app.js: a tap only, not a page swipe, a hold or edit mode). The weather widget is Pixel's At a glance style since #94
  (no card; the date, the glyph with temperature and condition, then the range and rain), its text fitted to the
  wallpaper like the lock screen's clock (`fitGlance`, lockglass.js `solveLock`, a dim veil from the top where colour
  and shadow cannot reach 4.5:1). New widgets need an app, a tap target and declared sizes (docs/WIDGETS.md).
- Cached apps (Android style; Player only so far): closing Player moves its window to the hidden
  workspace `special:cached` instead of quitting (playback stops, the media card and the audio stream go; a second
  close quits). The switcher, recents, quick switch, Close all and snapshots skip cached windows (`webapps.isCached`,
  phone-shell's `cached_client`). An open finds it in `focusClass`, thaws it and moves it back to a new workspace at the
  end of the grow (`webapps.uncacheWindow`, a cut), a warm open; the launch layer holds the icon until the switch.
  phone-memd freezes it like any background window and kills it under memory pressure without a "closed for memory"
  card.
- A flick home from the pill could become a tracked drag (its first speed sample read 0 when phone-shell's thread was late after the touch-down capture), and a track that ended before its second frame never switched home: the card shrank into the icon and the app came back (3 of 4 synthetic flicks). The pill's finger speed now uses the touch events' own times with the touch-down as the first sample (`ev_ms`, `lift_speed`), and motiond hands a track's pending switch home to the close that replaces it (`track_home`). A track whose picture is read after the drag ended is dropped (`track_gen`).
- The open starts at once: it waited for the app's picture to be read (decoded twice: once from the touch-down's `load`, once for the open), 20 to 66 ms after the tap; now one read per file (mtime, waiters join a read in flight) and the picture fades in from 15% of the grow, or from where the grow is when it comes. Pictures are made RGBA in the loader thread (the Vulkan renderer samples no 3-byte format and converted them on the main thread at first draw), and a texture read during a motion is uploaded with its next frame (`MotionLayer.warm`), the open's picture with the first.
- A fading layer draws each part at its own opacity: an opacity over the whole group was a full-screen offscreen pass per frame and the open's fade-out ran at 30 to 40 fps.
- The icon is copied (`grim -g`) once per class, size and picture and never during a motion: each copy is a screencopy that stalled the compositor 24 to 58 ms, inside the open that followed the tap. Compositor lane (2026-10-22 night): the copy still ran in most opens, for two reasons. It expired after 10 minutes, so the first open of an app after that copied at touch-down; and `iconSpecOf()` undid the press scale as a fixed 92%, so a rect taken while the press ran in or back (WebKit's mouse events after a tap start a second gesture as the press goes) read 57 px for a 60 px icon, and the next touch-down copied again at 60. Now the rect undoes the icon's own transform as drawn, and motiond keeps a copy until the icon's size or its `<img>` url changes (the url goes along with `motion-prep`; at most 64 classes). Where the time went (`port/tools/perf/comptrace.py` with `tsample.py`, a perf_event sampler of Hyprland's main thread): Hyprland's `CScreenshareFrame::copyShm` reading the frame back with `glReadPixels` (memcpy), faulting in grim's shm buffer and a fresh GEM buffer for the copy, 40 to 80 ms on an A510, in the press and the first frames of the grow. A pager swipe that starts on an icon sends `motion-prep` too, so the same copy explains the 21.6 ms Hyprland slice of a pager drag. Measured (`compprobe.sh open`, Files, 20 s still before each tap): before, the tap to the next panel commit 58, 26 and 66 ms; now with the copy cached 23, 10, 22, 29 ms and no commit gap over 20 ms in the 300 ms after the tap. A first open (forced with `COLD=1`) still copies at touch-down: 32 to 68 ms to the first frame, 12 to 18 since phone-boostd raises Hyprland too (docs/POWER.md, Touch boost).
- Workspace switches under the layer cut instead of crossfading (`ws_still`, 1.5 s: a running app's switch at the end of the grow, a switcher card's): the crossfade showed through as the layer faded out. A new window that opens on home (Files, started over D-Bus) is ready only after `evict_from_home` moved it (900 ms cap); a new workspace with no window of the launched class clears the layer after 600 ms instead of the 6.5 s deadline.
- Screencopy at a touch-down (2026-11-01): on a still screen a `grim -g` took 95 to 140 ms (21 to 31 ms while anything drew; one frame rendered just before grim had asked did not help). Cause, traced the next day (ftrace of Hyprland's main thread, its syscalls and page allocations): Hyprland renders and commits at once, then frees its monitor-sized mirror buffer at the first frame without a screencopy session, so every grim (a new client and session) makes it again: 2,550 pages (10.4 MB) faulted in by the main thread per capture, 33 to 81 ms of an A510 at its idle clock (whole grim 123 to 158 ms); with phone-boostd's touch boost 11 to 13 ms on an A710 (whole grim 33 to 63 ms). Fix: `port/packages/hyprland/0003-keep-mirror-fb-after-screencopy.patch` (hyprland 0.56.2-7) keeps the buffer 30 s after the last session; it takes effect when Hyprland next starts. A quick flick home (lift about 165 ms after the touch-down) therefore waited for its picture with the app frozen: the longest panel gap after the lift was 44 to 99 ms (typically about 90, `compprobe.sh flick`). Workaround until Hyprland or a dmabuf capture client fixes it: when a screencopy starts (the pill's capture and an app inside the page closing, `prep(kick=True)`; motiond's icon copy) the layer runs `kick(0.35)`, which changes one corner pixel of the layer between 0.2% and 0.4% black each frame (invisible, but a real change, so GTK commits damage and Hyprland renders) until the motion starts, 350 ms at most. Nothing runs at rest, and a touch-down with no copy (a folder, a pager swipe on an icon) gets no kick: with it, folder opens had a 22 to 35 ms first frame. After: longest gap after the lift 9 to 28 ms. The refresh rate is not the cause: phone-idled raises it 3.5 to 8.5 ms after the finger-down (#585 is the panel's own switch time).
- A close whose picture is still being read waits for that read instead of taking the texture cached under the same file name (the page close always writes one file, the pill's capture alternates two: the card could show an earlier app's picture), and starts on the frame after the picture's warm frame, so the upload is not inside the motion (2026-11-01). In-page close: one 25 ms frame in 6 of 6 before, max 9 to 10 ms after. Cost: a close starts 36 to 56 ms after its request (was 0 to 15 with the stall or the old picture). So the pill of an app inside the page (and of Settings) now sends `motion-pagecap` with the view's rect at the finger-down (`pillGesture`'s `down`, `pageCapture` in app.js), the shell copies it then (`MotionController.page_capture`), and the close a flick sends uses that copy when it comes within 1 s with the same rect (else it copies again, as when the keyboard went away and resized the view); motiond holds a close for the warm frame only when its picture was read under 50 ms before (2026-11-01: sweep.sh web, the close's first frame 17 to 42 ms after its command, mean 31, against 37 to 59, mean 49; the rest is the copy itself, grim and the read). A hold or a sideways swipe on that pill makes one unused copy.
- `motiond` logs one `motion stats:` line per motion (frames at full size, span, wait from the command to the first frame, frame clock max and p95 gap, gaps over 12 and 20 ms with where they were, ready, why it ended). Before and after (the layer's frame clock): open max 33 to 43 ms, p95 17 to 33, 3 to 6 frames over 20 ms, wait 19 to 66 ms; now max about 17 (one 24 to 34 ms gap in some opens), p95 9 to 17, 0 to 1 over 20 ms, wait 0 to 6 ms. Close max 9 to 17 ms before and after. Flick home: every one switches home (was 1 in 4 with a synthetic flick).
- Launch cancel (motion2 lane, 2026-10-22, iOS): a home swipe (24 px up) while an icon launch is on the layer takes it back: the grow plays backwards from where it is into the icon (`MotionLayer.cancel_open`, the close spring), then the layer goes and the real icon is under it (`motion stats: open ... end cancel`; journal `motion: launch of CLASS taken back`). The swipe is caught by the page's home pill on home (app.js sends `launch-cancel` while `launchLive()`, until `phone-motion-done`) and by the native pill once the app's workspace is in front (`cancel_drag` in phone-shell.py; the bar on home takes touch too during the launch, `launch_input`, so a swipe that starts as the app comes in is not lost to the app's window). `MotionController.cancel_launch` undoes whatever the launch has done so far: opens still waiting for their 440 ms `delay` do nothing (`POST /api/open/cancel`); a running app already switched in, or a new window already mapped, goes to the background and home comes back with a cut, under the layer (the reverse waits for it, 0.25 s at most, as a close does); a new app that was started but has not mapped yet maps in the background: a Chromium web app through a Hyprland window rule (`empty silent`, honoured for the shared browser's windows), a native app through a Lua `window.open` hook that takes the screen back to home in the same compositor turn (an exec's own workspace wins over any rule; no frame of the app is drawn, checked with foot; foot had the keyboard focus for that instant and phone-osk comes up on home, so the shell sends it away 0.45 s later, the first hide phone-osk accepts: the keyboard shows for about 0.4 s, `osk_away`). Rule and hook go with that window, the next launch or after 8 s. For 1.5 s (8 s for a new app) a switch to the cancelled app's workspace is undone (`on_workspace`). The app stays open in the background in every case (switcher card; phone-memd freezes it later as usual). Checked on the phone (the maintainer's unpublished notes scenarios and a recording, 2026-10-22): a running app 150 ms after the tap (no switch at all), Terminal 150 ms (no window started), 450 ms (window mapped after the cancel, kept on its workspace), 700 ms (mapped before, home switched back), YouTube from cold 300 ms (no window) and 900 ms (window mapped silently in the background); every time home stayed in front, and the open with its reverse had 0 to 3 frame gaps over 20 ms (the longest, 41 ms, as the cancelled app's window mapped). An app inside the page (apps/<id>, home3 lane) is taken back the same way: `MotionController.launch` keeps a launch context for it too, and `cancel_launch` only calls the page's `window.__pageLaunchCancel` (no server open, no window) and reverses the layer; the page then never opens the view, or closes it at once with no motion of its own (`closeApp(true)`) under the shrinking layer. Once the view is open the swipe lands on the pill inside it (`#homebar`), which sends `launch-cancel` while `launchLive()` instead of closing the app. Checked with Weather (`port/tools/perf/launchcancel.sh`): a swipe 150, 450 and 600 ms after the tap took it back (journal `launch of page:weather taken back`, `end cancel`, no frame over 25 ms), one at 1500 ms (layer gone) closed the app with the usual close motion.
- Web app hand-over: a cold YouTube start kept the layer's flat colour until the 1.2 s fallback (`web_timeout`) because its first colour report came 1.25 to 2.0 s after the window mapped: `color.js` waited for DOMContentLoaded, which m.youtube.com reaches late (340 KB of HTML and scripts). The report now comes from the first frames the page paints while it loads (docs/BROWSER.md "Status bar colour"), `bar.py` finds a loading web app's window by its host before Hyprland has the page title, and `on_openwindow` takes a colour that came before the window's event. Measured (`m2-web.sh`, YouTube from cold with the browser running, 3 rounds): colour 110 to 290 ms after the window mapped (was 1.25 to 2.0 s), layer gone 1.17 to 1.41 s after the open command (was 2.25 to 2.39 s); a recording shows the flat colour handing over to YouTube's own skeleton, no grey frame. `motion: no colour report from CLASS 1.2 s after its window` in the journal when the fallback still fires.
- One tap, one gesture (motion3 lane, 2026-10-22): WebKitGTK follows every touch tap with an emulated mouse press and release 20 to 40 ms after the lift, and `gesture()` took that as a second gesture: a second `motion-prep` (a second `hyprctl j/clients` and icon check in the shell) and a second unpress inside every launch; in a folder the echo's release launched the app a second time (two `open` commands to the layer per tap, phone strace). A mouse pointerdown within 500 ms of a touch pointer event now starts nothing (`mouseEcho()`, in `gesture()` and the folder panel); a real mouse (the harness) works as before. Checked with phone-touch (the same WebKit path as a finger): one prep per tap on the grid, one open per tap in a folder.
- Icons from their image: motiond reads a launched icon from the url of its `<img>` (the phone server's `/api/appicon`, full-bleed square PNGs, docs/ICONS.md) with GTK's own PNG decoder in a thread (13 to 27 ms in all; GdkPixbuf's glycin loader ran a bwrap sandbox per image, 22 ms, 174 ms for the first) instead of copying it from the screen. An image with any transparency (a glass glyph on the plate the page draws) and a letter tile still get the copy (`grim -g`). The journal says `motiond: icon CLASS from its image, N ms`. Measured with `compprobe.sh open` `COLD=1` (Files, 20 s still, 3 to 4 rounds): before, grim ran in every first open and Hyprland's main thread spent 17 to 20 ms in `copyShm` reading the frame back, 58 to 71 ms of Hyprland CPU in the 400 ms window, tap to first frame 8 to 31 ms, the open's longest frame 17 to 25 ms; after, no screencopy, Hyprland 32 to 41 ms of CPU, tap to first frame 4 to 15 ms, longest frame 16.4 to 16.8 ms.
- Close checks (motion3 lane, `compprobe.sh flick track swtrack`, Files, after 20 s still and warm, 3 rounds each): the flick home and the card's flight into the icon draw at 15 to 18 ms longest frame on the layer (one 24 ms second frame in 12 flicks) and 9 to 18 ms on the panel after the lift. The commit gap of 55 to 118 ms right after the pill touch-down is the screen holding still while the finger moves, not a stall (the app is still and the GPU even suspends in it); the app copy at touch-down costs Hyprland about 22 to 25 ms of main thread at 40 to 65 ms. A switcher opened from a pill hold took its fresh card pictures (`POST /api/windows/snap`, a window capture each) at 380 ms, inside the layer's settle onto the first card: 24 to 33 ms frames there after an idle screen. They wait for `__motionGave` now (the layer gave its card over); after, the settle's longest frame is 15 to 18 ms (one 24 ms in 12 rounds). Left: one 25 to 35 ms frame early in a tracked close, as home is switched in under the layer (not the eval's reply: sending the switch from a worker thread changed nothing).
- One open and one close for every app (anim lane, 2026-10-28). Settings was the last app with its own motion: `launch()` ran the page's ghost (`launchFx`: a flat card growing from the icon while a copy of the icon swelled toward the middle) and Settings' sheet spring at the same time, then faded the ghost; the fade ended with WebKit putting an older frame back on screen (the "flash" before Settings stayed, as #appview did before 2026-10-20), and its close slid the sheet down while every other app shrank into its icon. Now Settings goes through the layer like the apps inside the page: `pageLaunch()` in app.js (shared with `openAppMotion`) grows the icon to the sheet's rect (below the status bar, `settingsRect()`), `settings.open(section, {instant: true})` puts the sheet in place at `motionGrow() - 40` with no motion of its own, and `motion-ready` goes 160 ms after its next frame; its close (`settings.close()`, through `closeFx` given by app.js) sends `motion-pageclose` with the Settings icon on screen (`iconWhere()`, the dock, an Apps page or its folder; none: shrink to the middle and fade) and hides the sheet at once when the layer has drawn (`__motionTook`). A swipe on Settings' pill while its open is still on the layer takes the launch back (`launch-cancel`). Folder and search launches of apps inside the page and Settings use the layer too (they took the page's ghost before), and a page app closes into its home icon (`iconWhere`) before the icon it was launched from. `launchFx` and the sheet's own slide stay only for a page without the layer (`window.__phoneMotion` unset) and for Settings opened without an icon (`/api/navigate`, quick settings), which rises as a sheet but closes into its icon like the rest. The close is the iOS one for every app: the open grows out of the icon, the home swipe goes up, so the app goes back into the icon.
- Reduce motion: the layer cross-fades in place instead (iOS does the same; it used to grow and shrink even with Reduce motion on). `motion.reduce_motion()` reads `appearance.reduceMotion` from settings.json in motiond (again only when the file changed): an open shows the app's colour or picture at the window rect, fading in over `RM_IN` 100 ms, and the page asks for the app after `motionGrow()` 150 ms (440 otherwise); a close fades the picture where it is over `RM_OUT` 200 ms. Apps inside the page and Settings go through the layer with Reduce motion on too (they opened with no motion at all before).
- Checked on the Mac (2026-10-29, headless WebKit against the harness's mock server with `__phoneMotion` set): a tap on Settings sends `launch` (cls `page:settings`) and no page ghost shows; the sheet goes from closed to its place in one frame 470 ms after the tap (150 ms with Reduce motion), `motion-ready` 160 ms later; a pill flick sends `motion-pageclose` with the dock icon's rect and the sheet goes in the frame after `__motionTook`. Not yet seen on the phone: it stayed locked all evening (no recording without the owner unlocking it).
Switcher cards: `.sthumb` radius 28u, two-layer shadow, name label dim; the card icon and the big placeholder icon use `--ic-radius`, like the home icons.
Compositor motion (`hypr/hyprland.lua`, "Motion"): every animation leaf is set there, with the
curve `phone` (bezier 0.32, 0.72, 0, 1, the same ease the home page uses). Workspaces crossfade in
220 ms (home to app and back: the page draws the zoom, so a compositor slide would be a second
motion; the pill's quick switch slides, see Gestures). Windows pop in at 92% in 260 ms and out in
160 ms, tiled resizes (keyboard, rotation) move in 240 ms, fades take 160 to 220 ms, and the screen
wake fade (fadeDpms) takes 200 ms. Before, one `global` speed of 8 gave all of these 800 ms. The
layer rule `shell-no-anim` turns compositor fades off for `phone-overlay`, `phone-strip`,
`phone-backhint`, `phone-edge` and `phone-nav`, which draw their own motion (the overlay is mapped at
touch-down on the strip and used to fade in under the finger); `keyboard-slide` slides the keyboard
(`osk` for squeekboard, `phone-osk` since 2026-10-21; it only faded before) up from the bottom edge and back
down when it goes. Frame timing: `tools/perf/flipprobe.py SECONDS CMD` (root) counts
atomic commits during a command and prints each motion burst (frames, longest gap, gaps over 10
and 18 ms).
Frame audit 2026-10-18 (tools/perf/uiperf.sh, compositor commits, 3 rounds): pager swipes 8.4 ms average, longest 9.6 to 14.9 ms; trays 8.3 to 9.2 ms average, longest 10 to 22 ms (one 31 ms on the first open after a start: layers and tiles of the tray are painted as it slides in, a one-frame prepaint in place did not change it). Sheets (History, pickers): the page's second build of every row mid-spring is gone (`showChatsSheet`), `html.cs-prep` makes the #app layer when a finger lands on a sheet button. Keyboard: the home window resizes in two steps, and the pager waits 220 ms for the size to settle before laying out (it ran three times per keyboard cycle). Fixed: after a keyboard hide that blurs a field (and after a tap that focused a field with the keyboard up) the home page composited every 16.5 ms for 1.3 to 2.7 s with no script, style or paint, and the hide animation itself ran at 60 fps. Cause: phone-osk was a layer-shell surface on the OVERLAY layer; with squeekboard (TOP), with no keyboard, or with phone-osk on TOP there is no tail (hide burst 300 ms at 10 ms, was 1.4 s at 15 ms). phone-osk is on TOP now (keyboard/osk/main.py; the nav bar, mapped first, keeps the bottom: nav y 961, keyboard y 675 h 286). Tried and dropped (2026-10-18): a keyboard surface kept mapped while hidden (1 px, no zone) shows in 11 to 15 ms first frames instead of 20 to 53, but the hide direction got 27 to 59 ms spikes and the stacking order after a shell restart needs extra care, so phone-osk still creates its window on show; sheet layers made visible at touch-down gave no gain on the 26 to 59 ms first frame and slowed the close. Method: GDK_DEBUG=frames showed the home window's frame clock ticking at 16.7 ms with no layout or paint; bisecting through the WebKit inspector (tools/perf/ev.mjs: no JS reaction, no animation, no scroller needed), then keyboard variants.
Frame rate: the home and overlay pages render at the panel's 120 Hz. WebKit's `PreferPageRenderingUpdatesNear60FPS` feature (on by default) held them to 60 fps (requestAnimationFrame every 16.7 ms); `full_frame_rate()` in `phone-shell.py` turns it off for both views (8.5 ms measured). Nothing renders while the page is still, so idle power does not change. Keep animations cheap enough for an 8 ms frame. Adaptive refresh is live since kernel #128: the panel's `refresh` sysfs attribute switches 60, 90 and 120 Hz without a modeset (writes 120/90/60/120 checked on #131, the maintainer's unpublished notes 19:18). `shell/refreshgov.py` (a hook in phone-idled, 15 unit tests in `shell/test/refreshgov_test.py`, all pass on the phone, the maintainer's unpublished notes 18:03) holds the mode's rate while touched and drops to 60 Hz 2 s after the last touch and when the lit screen is untouched. The raise on a real finger touch is UNVERIFIED on the phone (synthetic taps from phone-touch never reach it, panel-1019.md 18:29), and so are the game cap (`steam_app_*`, `gamescope` at 60) and the off switch `adaptiveRefresh: false` in settings.json (UNVERIFIED). AOD entered from 60 Hz scans at 30 Hz, by design (panel-1019.md 20:1x). The DRM mode stays at the ceiling so WebKit, which reads the CRTC mode once, keeps the right idea of the screen; the maintainer's unpublished notes.

## Haptics

`haptic(name)` in `app.js` (and the same helper passed to `settings.js`) posts to `/api/haptic`
without waiting; `tick` is limited to one per 40 ms. `phone-shell.py` writes the pattern name and a
newline to `$XDG_RUNTIME_DIR/phone-haptics.sock`. Patterns: tick, tap, click, press, thud, success,
warning, error, notify. Do not add haptics to things that fire continuously (scrolling, typing).

| Event | Pattern |
|---|---|
| App icon tap, More menu open, transcript open, home flick, confirm sheet open | tap |
| Pager page change, agent choice, menu item, segmented choice, theme or accent pick, slider detent (every 10%), switcher snap to another card, edge back (the moment it arms, or the commit of a flick), sheet closed by swipe | tick |
| Send, steer, stop, every settings toggle, undo button, haptics slider release | click |
| Switcher committed (pill hold), card closed, lock | thud |
| Long press menu on an app icon | press |
| Wrong PIN | error |
| Unlock, agent turn finished on the home screen, undo done, login done, copy, Wi-Fi connected | success |
| Undo conflicts | warning |
| Any toast that reports a failure ("Could not ...") | error |
| Native pill: quick flick home | tap |
| Native pill: switcher commit | thud |
| Native pill: swipe to previous or next app | tick |

## Screen reader (stage 1)

Settings > Accessibility > Spoken content > Screen reader (appearance `screenReader`, off by default). Turning it on
asks first and says how to use it and how to get out. It covers the shell pages (home with Settings, the overlay, the
lock screen) and our web apps in their frames; Chromium web apps and native apps are not covered yet.

- Touch model (TalkBack's, our own code; `ui/reader.js`): a finger resting or dragging puts a focus ring on what is
  under it, ticks and speaks its name, role and state. A single quick tap does the same once no second tap follows
  (300 ms). A double-tap anywhere presses what has the focus (synthetic pointerdown, mousedown, pointerup, mouseup,
  click at its centre; text fields also get focus()). A quick flick right or left moves to the next or previous item.
  Two fingers drag the nearest scrollable box; where nothing scrolls, or on a slider, the drag goes to the page as a
  one-finger drag (home pages, sheets, the lock screen's swipe up to the keypad). A short two-finger tap stops speech.
- PIN and passcode keys are read as "Key", never their digit or letter.
- The system edge swipes are native surfaces (phone-shell.py: the top strip, the bottom gesture bar) and keep working
  with one finger.
- How it holds touches: `ui/sr-boot.js` is the first script of index.html, overlay.html and lock.html. With the
  switch on it adds window capture listeners for every pointer, touch and mouse event before any page script runs,
  stops each real event (`isTrusted`) and hands it to reader.js; synthetic events pass, which is how the reader
  presses. App frames get `pointer-events: none` and the reader looks inside them with elementFromPoint.
- Inert while off: sr-boot.js adds no listener and loads nothing; it only defines `window.srSync`, which each page
  calls with `screenReader` from /api/appearance and the appearance event. A change writes localStorage `sr` and
  reloads that page (at most once per 4 s, never when storage does not keep the key). The harness state
  `screen-reader` checks the off pages (no reader.js, no listener from either file, no `html.sr`, no ring) and the on
  behaviour (focus and speech, single tap does not press, double-tap does, two-finger scroll, a Calculator key inside
  its frame, PIN keys, turning off).
- Shortcut: hold both volume keys for 3 s (`bin/vol-key`) to turn it on or off; the volume does not change during
  the hold.
- Speech: `shell/a11y.mjs` (docs/API.md "Screen reader"), its own TTS helper with the assistant's voice, so labels and
  the assistant never cut each other off. First audio 36 to 105 ms warm; it unloads after 5 minutes without a label.

## Settings structure

`settings.js` builds a root list of rows with a short summary on the right (from `GET /api/controls`,
`/api/agents`, `/api/haptics`): Agents, Wi-Fi, Bluetooth, Notifications, Alarms, Haptics, Security,
Appearance, Display, Battery, Memory, Software update, Storage, Default apps, History, About. Each row opens a nested page (`#stp-<id>`) that slides in from the
right with a back button; the page underneath moves 28% left under a shade (parallax). On a nested page the
left-edge drag is interactive: settings.js takes the `#edge` pointerdown in a window capture listener (only
while a nested page is the topmost thing), the page follows the finger 1:1, the page under it follows in
parallax; let go past 42% of the width or with a flick (over 350 px/s) to go back, otherwise it springs back.
On the root list the edge swipe still goes through app.js `goBack()` and `settings.back()` (closes Settings).
Large titles: each page has a big title in its body and a small one in the bar; an IntersectionObserver
(`smallTitle()`) fades the small one and a hairline in once the big title scrolls under the bar. `navigate {view:"settings", section}` opens a page directly: `agents`, `wifi`,
`bluetooth`, `notifications`, `alarms`, `haptics`, `security`, `appearance`, `display`, `battery`, `memory`, `updates`, `storage`, `defaults`, `history`, `about`. Accessibility (`accessibility`, shell/ui/settings-access.js): Bold text, Text and display size, Increase
contrast (`html[data-contrast]`, theme/theme.css), Reduce transparency (the effective glass level is 0), Reduce motion and
Haptics on one page; its row is on the root list between Display and Battery. A tap anywhere on a row with a switch
flips the switch; the switch and other controls drawn under 44 px get an invisible 44 px hit box.
With `section:"notifications"` and `app:<appId>` it opens that app's page.
- Memory page: system memory and zram, the freeze switch, the allow-in-background list and Free up memory (docs/MEMORY.md).
- Security page: set, change or remove the 4 to 6 digit lock screen PIN (section `security`). Change and remove ask for the current PIN.
- Agents page: the sign-in, install and sign-out area.
- Haptics page: Haptics toggle, intensity slider (tick every 10% while dragging, click on release),
  Keyboard vibration toggle, test buttons (play even when haptics are off). Uses `/api/haptics`.
- Alarms page: alarm sound, alarm volume (10 to 80%), vibrate, snooze length, stop after, phone-alarmd status, Open Clock.
- Software update, Storage, Default apps: `shell/ui/settings-system.js` (builders passed in from settings.js). Software update checks when opened if the last check is over 6 h old, lists updates (pinned ones marked), Install asks for a second tap, then shows the phase and a bar (polled each second only while the page is open and an install runs), the snapshot number and "Restart needed" when system parts changed. Storage shows used and free (statfs), the categories from the last measurement with Refresh, the snapshot count and Clear caches. Default apps: one picker per kind (Browser, Videos, Music, Images, PDF documents, Folders, Text files).
- Display page: also Night light (switch, warmth slider, schedule with From and To).
- Search (the field under the Settings title): matches pages, the hand-written keyword entries in `search.js`
  (`SETTINGS`, for synonyms such as "vibration" for Haptics) and every individual setting in `settings-index.js`.
  That file is generated by `port/tools/harness/settings-index.mjs`, which opens each page in the harness and records its
  setting rows as `[page, label, card heading, kind, card key]`; data rows (networks, devices, apps, accounts) are left
  out. A row's id is page / card key / label: a tap on a hit opens the page, scrolls that row to the middle and marks it
  for 3 s (`.st-flash`). Run the script again (and push the file with the page) after adding or renaming a setting.
- Appearance page (owner 2026-10-29: "way way cleaner"): two cards. Theme (a small tile of the theme's colours, its name, opens
  Themes) and Accent (up to seven swatches inline); then Wallpaper, Home screen, Text and display size, Glass and motion,
  each a row with its current value that opens its own page (`themes`, `wallpaper`, `icons`, `textsize`, `effects`; settings.js
  `navRow`). Themes: "From wallpaper" on top with its Auto/Dark/Light control shown only while it is the theme, then Dark and Light
  grids of flat tiles drawn from the theme's own bg, surface, text and accent (`themeChip`), no wallpaper in them. Glass and motion
  holds the Glass slider and Reduce motion (`window.setReduceMotion` in app.js; localStorage `reduceMotion`). The last row, Mods, opens the Mods app (apps/mods, docs/MODS.md); the deep link `section: "mods"` does the same. Deep links:
  `navigate {view:"settings", section:"themes"}` and the other page ids.
- Battery page: also "Battery use", the share of CPU time per app since unplugged (`GET /api/battery/usage`).
- Notifications page: Do Not Disturb and its Schedule (Scheduled, From, To; `/api/notifications/schedule`), then the apps from `GET /api/notifications/apps`; each opens a page
  with Allow notifications, Pop on screen, Vibrate and Show on lock screen (`POST /api/notifications/app`).
  The list has one row per app name, A to Z: ids that share a name (Chromium posts under a new id per page) share the
  row, and its switches go to every id. Icons: the notification's own, then a stock icon for the phone's own sources
  (`STOCK_NOTIF` in settings.js), then `/api/appicon`, then a letter.
- Root list: each row leads with a glyph tile (`ROW_ICON` in settings.js): a fixed colour per row with Original icons, the
  accent on a soft tile with Tinted icons (`data-icon-style`).
- Wi-Fi page: draws at once from the last answer, else the network in use from `/api/controls` (about 0.1 s);
  `GET /api/wifi` rescans when its last scan is over 30 s old (about 5 s), then fills the Networks card (lock and signal
  glyphs, no percentages).
- History page: voice assistant turns show the spoken words in quotes and "Voice ·", not the assistant's prompt.
- Screen time page: rows merge by name; a class with a web app manifest takes the app's name, any other Chromium class
  counts as Browser; a limit on a merged row is set on each of its classes.
- Settings CSS that ships with settings.js (`POLISH_CSS`): the off switch knob is `--seg-thumb` (white with a soft shadow in
  light themes), grey hint lines wrap to three lines, no scroll bars on the pages, the root glyph tiles.

## Notifications, banners and trays

```
app --D-Bus--> phone-notifyd --unix socket--> phone-server --SSE /api/events--> overlay page
notify-send                (state, history,        (notifications.mjs)           (banner, notification
bin/notify                  Do Not Disturb)                                       center, control center)
POST /api/notifications/send ----------------> (same pipeline) <---- taps, actions, replies, dismiss
```

- Stacks and duplicate merging are in docs/NOTIFICATIONS.md: notifyd gives every notification a
  `thread` and a duplicate key, and the shade and the lock screen draw the same stacks from `shell/ui/notif-stacks.js`.
- `phone-notifyd` (`shell/notifyd.py`, unit `phone-notifyd`, `Type=dbus`) implements
  `org.freedesktop.Notifications` 1.2: `Notify` with `replaces_id`, actions (the `default` key is the
  tap, `inline-reply` becomes a reply box), hints (`urgency`, `category`, `desktop-entry`,
  `image-data`, `image-path`, `transient`, `resident`, `value` for progress,
  `x-canonical-private-synchronous` as a replace tag), sanitized body markup (b, i, u, br, a),
  `CloseNotification`, `GetCapabilities`, `GetServerInformation`, signals `NotificationClosed`
  (reasons 1 expired, 2 dismissed, 3 closed by the app), `ActionInvoked`, and KDE's
  `NotificationReplied`. `ActivationToken` is declared but not sent (a daemon has no
  xdg-activation token to give). No sounds yet.
- Focus (`shell/focus.mjs`, Settings > Focus in `shell/ui/settings-focus.js`, its root row with
  wiring-all): Do Not Disturb, Sleep, Work and Personal. One on turns phone-notifyd's Do Not Disturb on, and notifyd
  lets that Focus's apps through (it reads settings.json `focus` with the other defaults); calls ring through as its
  "Allow calls from" says (everyone, favorites, chosen people, no one; calls.mjs `callQuiet`). Each has a schedule
  (start, end, days; it may pass midnight), checked once a minute only while a schedule or a timed Focus exists; one
  turned off by hand stays off until its window ends. Do Not Disturb turned off in the control center ends the Focus,
  and the Do Not Disturb tile names the active Focus ("Sleep").
  People and repeat callers (as iOS): a text from a contact on the active Focus's People list alerts through
  it (messages.mjs and the server notify carry `from`; notifications.mjs asks `focus.messageAllowed` and sends
  notifyd the hint `x-phone-through`, which notifyd trusts only on notifications sent through the API, so an app
  cannot set it). Repeated calls: a second call from the same number within 3 minutes (1 to 15, `/api/focus/repeat`)
  rings through any Focus and plain Do Not Disturb; on by default (`focus.noteCall` from calls.mjs `ringFor`).
  Settings: a People card on each mode and a Repeated calls switch under Calls from.
- State: active notifications and a history of 200 in `~/.local/share/phone/notifications.json`
  (also Do Not Disturb and muted apps), written 0.8 s after a change and on exit. The history shows in the
  shade: History next to Manage at its foot (2026-11-07, as Android 16) lists the closed ones newest first
  in days (Today, Yesterday, then dates) with their time of day; a tap shows a card's whole text; the header turns to
  History with Clear (empties it, `POST /api/notifications/history`) and Done; the next pull starts on the
  notifications again. Not on the lock screen (the shade does not open while locked). Apps group by
  desktop entry, else app name. A positive `expire_timeout` removes a notification after that
  time (reason 1) unless it is resident; `-1` and `0` keep it until dismissed. Transient ones go
  after 6 s. Do Not Disturb removes banners but not the shade; urgency critical always gets a
  banner. Per-app settings (allow, banner, haptic, lockscreen; docs/API.md) are kept under `apps`; an app with allow off is dropped and only counted. notifyd plays the `notify` haptic through `phone-haptics.sock` for banners and vibrating notifications. Snoozed notifications are saved and posted again when due.
- The server connects to the socket `$XDG_RUNTIME_DIR/phone-notifyd.sock`, reconnecting every 2 s,
  and turns notifyd's events into `notification`, `notification-closed` and `notification-state`
  on `/api/events`. It also raises the phone's own notifications through the same pipeline: an
  agent turn finished or failed (banner only when the owner is away from the home screen or the
  phone is locked), battery low (20, 10, 5 percent; 5 is critical), battery full (a connected charger shows the overlay toast instead of a banner).
- Process model: `phone-shell` is the only GTK/WebKit process. It hosts the home window, the nav pill,
  the edge strip and the overlay (strip plus overlay view). The overlay view is created with
  `related_view=<home view>`, so both pages share one web process and one network process (if WebKit
  refuses the property the host logs it and uses a second web process). `phone-overlay.py` and the unit
  `phone-overlay` remain as a stub that checks `$XDG_RUNTIME_DIR/phone-overlay.hosted`, logs and exits.
  Idle cost: nothing runs while the overlay is unmapped (no heartbeat, no watchdog timer).
- Hang monitor (`HangMonitor` in `phone-shell.py`): every 5 s while the screen is on the
  host asks the shared web process for a trivial script result, and the overlay watchdog asks at once
  when a page that said busy stops reporting. No answer within 6 s: the journal gets
  `watchdog: web process did not answer` with the process state, wait channel, CPU and busiest threads.
  A hang report follows: the native stacks of every thread (`eu-stack -m` through phone-sudo, since Yama
  refuses ptrace of a sibling) go to `~/.local/share/phone/hangs/<time>.txt` (last 10 kept), and the
  journal line `watchdog: hang report in ...: thread NAME: frames` gives the busiest thread's top frames
  (`jit?` frames are JIT code, so a script loop; libwebkitgtk is layout or style; libgallium the GPU driver).
  Then the process is ended and phone-shell exits 75, so systemd starts it again with both views in one web
  process (about 15 s from the hang to a working screen). Before, such a hang left the overlay dead and the
  home page missing every lock until bin/aod restarted the shell after the next power key press.
- Never install SIGUSR1/SIGUSR2 handlers in phone-shell: JSC's GC uses them. WebKit's JavaScriptCore stops threads
  for a collection with a signal (SIGUSR1 here), and the shell's UI process has a JS heap of its own (it converts
  `evaluate_javascript` results). A `GLib.unix_signal_add(SIGUSR1)` input census (99b7d0b, reverted in
  05a2758) deadlocked the shell on 2026-11-04 15:34 after a GC sent its stop signal: the collector waited in
  `WTF::Thread::suspend`, the main thread in `JSC::Heap::acquireAccessSlow`, and the home screen froze for 30 min.
  Trigger diagnostics over the shell's own channels (a server route the page or host already listens to), never a signal.
  The census is back that way (2026-11-04): `POST /api/debug/census` writes
  `$XDG_RUNTIME_DIR/phone-shell-census`, `InputCensus` in phone-shell watches it (Gio file monitor), counts for 8 s and
  writes `phone-shell-census.json`, which the route returns (docs/API.md "Debugging").
- GPU recover check (`GpuRecoverWatch` in `phone-shell.py`, policy in `shell/gpuwatch.py`, 16 tests in
  `shell/test/gpuwatch_test.py`; hw plan H2 step 5, 2026-10-28): the shell reads `/dev/kmsg`
  (dmesg_restrict is 0) for drm/msm's `hangcheck recover!`. After one, at once if the screen is on, else at the next
  wake, it asks Hyprland for a 1x1 `grim` screencopy, which needs a rendered frame. A frame within 2 s: the journal
  says `gpu: Hyprland renders (screencopy in N ms, ...)`. None: `gpu: no frame from Hyprland within 2 s after a GPU
  recover ...`, the web process is ended and the shell exits 75 like the hang monitor, so systemd brings the views
  back fresh. The restart leaves `$XDG_RUNTIME_DIR/phone-gpu-recover`; the new shell checks once more and only logs
  (`still no frame ... not restarting again`), so a GPU that stays dead costs one restart, not a loop; at most one
  restart per 5 min. A probe that cannot run (grim missing, screencopy refused) is logged and restarts nothing.
  phone-locker is never touched (stopping it would unlock the phone). Idle cost: one fd in the main loop, woken
  only by kernel log lines. The wake loop that brings out these hangs is `port/tools/perf/gpuwake.py`.
- The #552 hang, found and fixed 2026-10-22 (write-up for Mesa: `port/research/mesa-freedreno-batch-cache-deadlock.md`):
  a deadlock in Mesa's freedreno driver. Its batch cache has 32 slots shared by every GL context of the web
  process, and a context can only free slots it owns. The assistant's edge glow (a 260vmax conic gradient
  turning inside a mask) made the overlay's compositor fill all 32; when the home page's compositor then needed
  one, it waited for it inside `eglCreateSyncKHR` while holding the EGL display lock, which the overlay's
  compositor needed to flush and free its slots. Found with a symbolized Mesa build and a cache dump at each
  starvation. Repro (lock, wake, unlock, start the assistant, stop, repeat): a hang in 7 to 28 cycles before;
  0 in 100 and 0 cache starvations with the glow as a still gradient whose hue turns (assistant.css; since
  2026-10-22 the filter turns on the masked frame, not the gradient inside it: same look, 18% less GPU work). Rule for
  overlay and home page effects: animate transform, opacity and filters on screen-sized layers, never a layer
  many times the screen's size, and keep render passes per frame low (masks and filters each cost one).
- The overlay (class `OverlayHost` in `phone-shell.py`) holds two layer-shell surfaces in the
  overlay layer. `phone-strip` is a 14 px transparent strip along the top edge that catches the pull
  down and tells the page how far the finger is. `phone-overlay` is a full-screen transparent WebKit
  view of `/overlay.html`; it is mapped only while something is visible. In banner mode its input
  region is cut down to the banner rectangle (the page reports it), so touches elsewhere reach the
  app; the rectangle starts below the strip, so a pull from the top edge brings the shade down with the
  finger over a banner too (until 2026-10-22 the banner took that pull). In tray mode it takes all input,
  and the strip hides until the tray closes. A banner or the HUD that comes up while the shade closes gets
  its rectangle once the shade has closed.
  The page says `{op:"ready"}` at the end of `overlay.js`; the host starts a 3 s one-shot after each load
  and, with no word, reloads the view (every 4 s, 12 tries, journal "overlay: page scripts did not start"). A page
  can finish loading with its scripts and styles missing when `phone-server` restarts at that moment; before the
  check, trays and banners were dead until the next `phone-shell` restart.
- HUDs: `POST /api/hud {kind: volume|brightness}` (from `bin/vol` and `bin/bright`, which the volume
  keys call) slides a vertical pill in at the left edge, hides it after 3 s, and the pill can be
  dragged to set the level (a haptic tick every 10 percent). Under the volume pill a route button
  opens the audio output picker beside it (phone speaker, Bluetooth, USB, wired; `ui/outputs.js`,
  `/api/controls/output`); the pill stays while the picker is open (8 s without a tap closes
  it), and the button shows the active output's glyph when that is not the speaker. A second button
  under it opens Ringtone, Notifications and Alarms sliders beside the pill (Android's expanded
  volume panel): each saves its own level (`ringVolume`, `notifyVolume`, the alarm volume 10 to 80
  through `/api/alarms/settings`), ticks every 10 percent like the pill and plays a sample at the new
  level when the finger lifts (ringtone and notification only in Ring mode; in Vibrate or Silent
  those two rows are dimmed). The button shows only when `GET /api/sounds` answers. The control
  center's media card has the same button after Next, which opens the list under the card's row. When the charger connects the server emits
  `charger` and the overlay shows a toast with the battery level (it takes no touches). Both use
  banner mode: the input region is just the pill (the toast adds none).
- Banners: slide down from the top, show icon, app, time, title, two lines of body, up to three
  action buttons and a progress bar. Five seconds (the notification's own timeout up to 15 s;
  critical stays). Tap opens it, swipe up or sideways hides the banner (the notification stays in
  the shade), pull down opens the notification center. No banner while locked or while a tray is open.
  For its first 700 ms a banner takes no touch (its rectangle is left out of the input region). GDK sends an input
  region to Hyprland only with the surface's next commit, so after each region the page draws one frame
  (`commitFrame` in overlay.js; phone-shell.py `apply_region` also queues a draw). Without that a banner that had
  stopped moving kept the empty region and every touch on it went to the app below. Each region change is
  logged: `overlay: region [[x,y,w,h]]` in the phone-shell journal.
- The pull-down (overlay.js, after Android 17): one shade, `#nc`. There is no standalone control center: a pull
  anywhere along the top edge, left to right, brings this shade (the strip's left and right zones are gone,
  2026-10-19), and every way to the controls (`POST /api/tray {which:"controls"}`) opens it expanded. At its top a clock and date, battery and
  Settings, then the first six tiles of the control center layout as round buttons (tap toggles, long press
  opens the tile's Settings page) and a brightness slider, then the notifications. The quick settings morph
  into the full control center (`#cc`, no panel of its own) on a second pull: pull down on the open shade's top
  block or the notifications header (or anywhere on the list when it fits). The first pull from the top edge moves
  the shade at twice the finger, so it is down after half the screen: the middle stop (quick settings row and
  notifications), marked by a haptic tick. That stop is sticky (owner, 2026-11-04: it was "too easy to get to the
  control center and not notifications"): the same finger brings the control center only past `X_DETENT` (1.5)
  times the shade, about 75% of the screen, and it expands only on a slow release past 35% of it (another 10% or
  so); a flick, however long, lands at the middle stop. Before, a strip pull expanded once the finger passed about
  54% of the screen, and a flick needed only 12% of the control center (`pullApply` and `release` in overlay.js).
  Two fingers from the top edge (2026-11-04, as Android) go straight to the full control center: no
  middle stop, it starts over the shade at 60% of the way down, and a release that opens anything opens it all. GTK's
  GestureDrag on the strip gives up once a second touch is down, so from then on the strip's touch controller drives
  the same pull from the first finger's travel (`on_strip_touch` in phone-shell.py, `pull(null, 'two')` in overlay.js).
  Checked with a virtual multitouch screen: one finger rests at mid, two at full.
  With Settings > Accessibility > Speak Screen on (appearance `speakScreen`) the two-finger pull reads the screen
  instead: the shade follows the first finger, goes back up at the lift and `POST /api/speak/start` runs (`speakNow` in
  overlay.js); its bar is `ui/speakscreen.js` on the overlay (docs/ASSISTANT.md "Speak Screen"). Progress is the pull distance over the growth of the layout (`morph()` in overlay.js):
  each quick settings tile and its full-grid tile travel together along one box, from the small tile's to the full
  one's (translate and scale), and crossfade: the full tile (above) fades in over progress 0.15 to 0.45, the
  compact one fades out over 0.25 to 0.55; both icons share one path (centre and glyph size,
  counter-scaled). So progress 0 is exactly the compact shade and 1 exactly the full grid, with no swap at either
  end (ccmorph lane, 2026-11-17: until then the compact row was hidden the moment the control center came out and
  the full tiles stood in for it without labels, other corners and a glyph twice the size, a jump at the start of
  every expand and the end of every collapse). The compact text keeps its size beside the icon and fades over 0.22 to 0.52, the full labels come in over 0.35 to 0.75. The other tiles, the
  sliders, the player and the footer fade and grow in place row by row (top row first going out, bottom row first
  coming back) with a short slide, under the morphing tiles; the clock row crossfades into the full header, and the
  notifications slide down and fade. A collapse spring stops at the compact shade instead of dipping under it. Both layouts are measured once per expand (offsets), each frame writes transforms and opacity only.
  Reversible mid-gesture; on release it springs to the nearer end with the finger's speed. `#xscrim` (invisible)
  takes taps on the faded notifications. Swipe up on the control center puts it back (a hard flick up, over 1.5 px/ms, or a swipe past
  its top closes everything). Tap the dimmed part, swipe in from either side edge (the overlay lies above the
  native back edges, so it takes the back gesture itself), Escape or `POST /api/tray {which:"close"}` close
  everything. `POST /api/tray {which:"controls"}` opens it expanded. Two springs on one rAF loop: `T` the
  shade, `X` the control center (its offset is the shade's plus its own, so it rides along when the shade
  closes). A vertical drag from anywhere on the control center moves it, tiles and sliders too (the first 8 px
  decide between that, a tile tap and a slider's sideways drag); with edit mode or a body that scrolls, only
  the header and the handle do. A grip whose lift never arrived (the surface unmapped under the finger) is
  replaced by the next touch, and a spring caught by such a finger resumes on the next heartbeat.
- Motion (overlay.js): the pull-down follows the finger from the first move, 1:1 for drags on it and twice the finger for a pull from the top edge (the strip's 6 px start is
  subtracted), with a rubber band past fully open, and on release a spring (damping ratio 0.88, k 520,
  c 40; reduce motion k 1100, c 66) takes the finger's velocity and can be caught again. Banners, the
  HUD pill and the charging toast move on one small spring helper (`springMotion`, k 600, c 44, ratio
  0.9): enter, timeout exit, a fling at the finger's speed, spring back; opacity follows the position;
  no CSS transitions (the end of an accelerated one can show a stale frame). Pulling a banner down
  rubber-bands, past 40 px it opens the shade. Dragging the HUD pill moves its fill 1:1. An open request while the
  shade is still closing (a close and an open back to back) turns the spring around where the shade is. Motions
  that start without a finger (banners, HUD, toast, `POST /api/tray`, springs that run past phone-idled's 2 s touch
  hold, the assistant's fade) send the host `refresh-busy` (`fastHz()` in overlay.js; phone-shell.py
  `refresh_busy()` keeps the latest end of the home page's and the overlay's hints), so they run at 120 Hz instead
  of the idle 60 Hz scan (2026-10-22, trayprobe: 60 to 78 fps before, 101 to 109 after). The 60 to 120 Hz switch takes
  25 to 45 ms, so the server also writes `phone-refresh-soon` when it sends the event that starts such a motion
  (`shell/util.mjs`, phone-idled raises the panel on it), timed exits hint 80 ms ahead (`preHz`), and a spring asks for
  its first frame before it posts its host messages (docs/POWER.md "Refresh rate"). Journal lines
  for perf: `tray spring`, `tray drag`, `stack open|fold` (and `lock stack open|fold` from the locker), `banner in|out|fling|back`, `hud in|out`, `toast in|out`
  (port/tools/perf/trayprobe.sh, pullprobe.sh, bannerprobe.sh).
- Layer rule for the pull-down (2026-10-22, cc-switcher lane): on this WebKit a composited layer whose
  transform goes between `none` and a value, or whose opacity goes between 1 and less, is painted again together
  with every layer inside it, and a layer at opacity 0 is not painted until it shows. So while the shade is on screen
  its moving layers rest at `translate3d(0,0,0)` (`ID` in overlay.js) and between 0.001 and 0.999 opacity (`op()`), also
  at progress 1 of the morph, and go back to "" only once hidden. Before, a close of the expanded control center from
  rest painted 34 layers in its first frame, an expand 21, and the other tiles 10 more halfway through (WebKit
  Timeline, `uiperf.sh expand` with `TL=1` and `tools/perf/tlpaint.py`); now an expand and a close paint none. The
  control center is also kept warm while the shade rests open (`xWarm`, 150 ms after the shade lands, and after a
  swipe back): live, laid out at progress 0, at opacity 0.001 (invisible) with `.warm` (no pointer events), so the
  expand only changes transforms and opacity. The tile press uses the `scale` property (the tiles keep an inline
  transform), a busy tile's 0.6 is written by the morph, and the compact row hides by opacity on its own layer.
  Measured (ovprobe.sh xspring, no finger): the second frame of a close of the expanded control center from rest 8 to
  16 ms (15 to 35 before). The wait from the request to the first frame of a spring from rest (`first`, 7 to 29 ms)
  is the frame clock waking from idle at the 60 Hz scan, not page work: those frames do one style pass and no paint.
- Pull-down smoothness (2026-11-01):
  - First pull: after the page loads (a boot, a phone-shell restart; or at the first unlock when it loads locked) the
    page takes the surface once with no input (banner mode), lays the open shade and the control center (collapsed,
    expanded, collapsed) out at opacity 0.001 for 4 frames, and puts them back (`warmUp`, journal `overlay: warm-up
    done`). The first finger pull then ran like any other (longest drag gap 59 -> 17 ms, none over 18). #839: the
    memory the first pull took (+200 MB of GPU buffers in the shared web process) is taken at load instead; the
    plateau (about 700-800 MB) stays: the decision is to keep it, for pulls that never stall.
  - Kept layers (`KEEP`): after the warm-up the shade and its dim layer keep their layers when the shade closes
    (`.anim` stays; children rest at `ID`/0.999), and the control center stays warm while the shade is closed too
    (`ccRestWarm`): a pull from closed re-created and painted them in its first frame (21 to 33 ms), a pull that went
    on into the control center made it live from cold at the crossing. No measurable memory cost.
  - The finger is resampled at every frame while a drag runs (`resampled`, 5 ms behind, between the two samples
    around that time or along the last slope at most one sample interval): a drag painted only in frames where a
    sample had arrived, so with any jitter some frames got none (strip pulls: gaps over 12 ms 18 -> 2).
  - A grip drag takes pointer capture; an expand from a warm, unchanged control center does not measure again.
  - phone-boostd puts a 515 MHz GPU floor under touches and motion hints (kernel lane): the GPU ramping from 220 MHz
    was where the remaining single misses came from (gaps over 12 ms 193 -> 117 over all gestures, dismiss 40 -> 2).
  - Left (parked): a finger dragging the control center's expand or collapse misses about 4 of the
    first 36 refreshes (11%); everything else in the pull-down (strip pulls, shade drags, every spring) draws every
    refresh. Measured per refresh with `WAYLAND_DEBUG=client` (presentation feedback carries the vblank sequence). Cause: the composite cost of the per-tile morph's translucent
    layers, which fits a refresh with no input but not while touch events land on the same surface. Not the cause: the
    page script (0-1 ms) or its style and layout (1-2 ms), GTK's refresh interval, layer-shell, Hyprland (discards
    nothing), WebKit itself (a bare page with 40 changing tiles, a finger dragging inside it, draws every refresh:
    the maintainer's unpublished notes), touch-down (a 300 ms hold before the drag changes nothing). Tried without gain:
    painting from pointermove; the grid moved as one layer during the drag (an opacity on `#cc-body` drew the whole
    grid offscreen each frame; tiles fading on their own: expand 5.1 -> 3.5 misses, collapse unchanged, N=12, removed);
    keeping the faded layers drawn at 2% (worse: 3.9 -> 6.2). Fewer translucent layers per frame is the only lever.
    Also left: a pull that lands on the page within about 1 s of a close (the strip is still parked) goes through
    WebKit's pointer path and has one 30-58 ms frame.
  - Measure: the maintainer's probe scripts (not published): panel commits per gesture kind, and the first pull's GEM
    cost.
- Other overlay modules that need the whole surface and its input (the assistant):
  `window.phoneOverlay.claim(id, true)` maps it, and must be called again at least every 30 s;
  `claim(id, false)` lets go. A claim not renewed for 30 s, or held for 60 s, is dropped (after the
  60 s cap the id is refused until it releases), and every take, release and drop is a journal line
  (`overlay: claim ...`). So a stuck module cannot hold the screen's input. A banner or the HUD shown during a
  claim keeps the host in tray mode (all input); before 2026-10-22 it switched it to banner mode with an empty
  region, and the assistant took no touch after a "volume up" or a notification.
- Tap on a notification (`POST /api/notifications/open`): its `default` action, else its
  `x-phone-navigate` view, else the app's window, else launch its desktop entry.
- Control center: tiles for Wi-Fi, Bluetooth, Cellular (starts and stops the modem; there is no
  SIM), Rotation (Auto or Locked; Locked is a portrait lock), Do Not Disturb, Auto brightness, Flashlight (only when `/sys/class/leds`
  has a flash or torch LED), Appearance (light and dark), Display size, Screen recording (`shell/ui/screenrec-cc.js`, added through
  `window.phoneCC.addTile(id, def)`, the hook in overlay.js for tiles from other files; `set(patch)`, `onEvent(fn)`, `hap`, `closeTray`); sliders for brightness and
  volume (slider icons use the `.sl-ic` class); media buttons when `playerctl` sees a player, else the battery. Long press on Wi-Fi or
  Bluetooth opens that Settings section. The page paints the last known state at once and refreshes
  from `GET /api/controls`.
- Plain browser test: open `http://127.0.0.1:7777/overlay.html#nc` (the shade) or `#cc` (expanded) in `firefox` on the phone
  (no layer shell, so no banners, but the trays and all data work; the server listens on localhost only).
  `POST /api/tray {which}` opens a tray on the real overlay.
- Restart notifyd: `systemctl --user restart phone-notifyd` (apps keep their notification ids, but
  ids from before a restart cannot be replied to by the app that sent them). Restart the overlay:
  `systemctl --user restart phone-shell` (the overlay lives there). Logs: `journalctl --user -u phone-notifyd -u phone-shell`.
- mako is gone. If `mako` is installed, its D-Bus activation file would race for the name:
  remove the package (`sudo pacman -Rns mako`). `dbus/org.freedesktop.Notifications.service` makes
  D-Bus start `phone-notifyd` if something sends a notification before the unit is up.

## Switcher

A horizontal carousel of large cards, most recent app in the middle and older apps to the left, as
on iOS (order from Hyprland's focus history in `GET /api/windows`). Backdrop: the wallpaper blurred
once on a 40 px canvas (`--wall-soft`, customize.js) under a 62% tint of `--bg`, drawn on its own layer
(`#switcher::before`: as `#switcher`'s background it was painted again, the whole screen, in every frame its opacity
changed); `#switcher`'s opacity follows the reveal each frame. The backdrop, the row and the cards stop at opacity 0.999
(`SW_OP`, see the layer rule under the pull-down: crossing 1 repainted every card), and start at 0.001 (`SW_LO`): at 0
WebKit paints nothing under the layer, so the backdrop and the card pictures were all painted in the reveal's second
frame. The reveal also waits one frame after the cards are built, so that frame paints them unseen before anything
moves (page2 lane; open through `/api/navigate`, swnav.sh, 6 to 8 rounds: longest frame 17 to 64 ms,
median 33, before; 10 to 25, median 12, after). Each card: icon and name above, the picture below. Opened from the home pill it
tracks the finger (`swTrackStart/Move/End`; the window list is fetched and its pictures decoded when the
finger lands on the bar, `swPrefetch`). Measured 2026-10-17 with 3 apps (swprobe.sh): open, scroll and
kill springs p95 9-11 ms, 0-4 frames over 12 ms (before: p95 16-45, 14-29 over); the finger phase p95 13-28; the native pill can drive the same from inside an app
through `window.phonePill("start"|"move"|"end", dx, dy, how)` (the app's card starts full screen and
shrinks under the finger; phone-shell side with the games lane). Cards are moved with transforms only, driven by springs
(stiffness 400, damping 38, interruptible, one rAF loop in `app.js`). The carousel follows the
finger 1:1 from the point where the axis was chosen (the 8 px slop is not added at once, so nothing jumps; a card caught while it springs back is picked up where it is; pulled down it gives like a rubber band), carries a flick (finger velocity times 220 ms, at most 4 cards, `swSnap`) and snaps to a card. Only
changed transforms and head opacities are written each frame, and `.shead` has its own layer, so a
fading name never repaints a card's picture. A card swiped up
follows the finger and shrinks slightly; past 12% of the screen height, or faster than 0.5 px/ms
after 24 px, it flies off the top (thud), `POST /api/windows/close` runs and the other cards slide
together; otherwise it springs back. Tap opens the app (the card zooms to full width), swipe down or
tap empty space leaves (back to the app it came from when it was opened from a native pill).
Swiping the last card away goes home (`s.hadCards` in `swFrame`). Opened with no apps, it shows an empty state.
Swiping a card away stops the app, as Android removes a task (`shell/background.mjs`): the window
closes, and 1 s later, if no other window of the app is left (or the app ignored the close), the whole
app stops: phone-memd `{"cmd":"stop","target":"<scope unit>"}` kills every `app-*-<PID>.scope` of it
(Chromium's renderer scope, Steam's helpers) and leaves no "closed" card; without memd, SIGTERM and
`cgroup.kill` 3 s later. The server log says how (`journalctl --user -u phone-server | grep "apps: stop"`).
A swiped card stays gone (15 s grace while its app stops); a "closed, tap to reopen" card is dropped
when the same app runs again, so each app shows once. "Close all" (`POST /api/windows/clear`) stops
every app except those with `keep` in `/api/windows`: audible sound, the allow list (Settings > Memory),
terminals; those cards stay and a toast says why. Portal-owned windows (GNOME Software opened by a
link) only lose their window. Apps that run without a window come last as dimmed cards, "In background
· CPU · MB" (only apps that showed a window or have a .desktop entry, never helpers); phone-memd stops
them itself 20 s after their last window closed unless they play sound or are allowed. Waydroid and
system services are not app scopes and are never stopped. When an app has really stopped (or quit by
itself) after a swipe or Close all, the server sends `app-stopped` and the page shows "Calculator
stopped" (one toast "Stopped N apps" for Close all).
Bug fixed 2026-10-17: from 2026-10-16 evening a swipe up on a card never closed it: the switcher's
move handler stored the card offset in `g.y0`, which is the gesture helper's touch origin, so `g.dy`
became the absolute finger position. It now uses `g.cy0`. `/api/ui-text` `switcher.end` shows the last
switcher gesture (axis, dy, cancelled); `motionHome.menuClose` says what closed the long press menu.
The long press menu ignores the lift's own events for 300 ms (WebKit closed it on the lift before).
Thumbnails (2026-10-17): `POST /api/windows/snap` (shell/background.mjs `snapWindows`) runs
`grim -T <stableId> -s 0.5 -t jpeg` per window: ext-image-copy-capture of that window alone, which
Hyprland renders also when the window sits on a hidden workspace (133 ms, 540 x 1206, about 35 KB;
`stableId` from `hyprctl -j clients` is the toplevel identifier). The page asks for it 700 ms after it
arrived home from an app (the app just left) and once the switcher is still, 380 ms after it opened at the earliest
(`swFreshWhenStill`: its springs at rest, no finger on it; the middle card and its neighbours; a picture under 4 s old
is kept), and swaps a new picture in after it decoded. At a fixed 380 ms the capture and the swap fell inside the
reveal of an open from `/api/navigate` (a 111 to 121 ms frame) and in the finger phase of a tracked
open; since 2026-10-22 an open through `/api/navigate` has its longest frame at 15 to 50 ms (the first after the cards
are built), the rest 8 to 11 ms. One grim
at a time, nothing between requests. Hyprland fails a window capture when the window cannot be copied right
then, mostly when its size changes under the capture (the keyboard showing or hiding as the app is left), and
grim 1.5.0 then segfaults (a NULL output in its failed handler for `-T`, fixed upstream on 2026-09-10, not
released) instead of exiting 1: 7 of 12 snapshots of a fresh foot with keyboard toggles, 1 of 10 without
(2026-10-21). So a failed or crashed grim is tried once more after 300 ms (`apps: snap: grim -T ... crashed`
in the server journal), and only when that fails too is the window left alone for 20 s with its last picture.
Each crash still leaves a small core dump (`coredumpctl list grim`); nothing else is wrong. The full screen grab below is what `bin/hypr home` still does.
Older note: a screen grab cannot capture windows on hidden workspaces, so that picture has to be taken while
the app is on screen. `bin/thumb-grab` runs `grim -s 1.5 -t jpeg` of the output (540 x 1206: grim's
scale is relative to the logical 360 px width) and saves it as
`~/.local/share/phone/thumbs/<window address>.jpg` (written to `.tmp` then renamed). A card
without a file shows the app icon on the surface color, and a card keeps its last picture. The shot
includes the pill bar and the on-screen keyboard if they were up. Web apps in the overlay have no
thumbnail. The native pill used to grab at touch-down; it no longer does: a grim screencopy makes
Hyprland read the whole frame back on its own thread (cost: the first frame of a flick home, 55 ms
measured), and rounds of them overlapped two panel TE stalls.
`bin/hypr home` (so `POST /api/navigate` and scripts) runs `bin/thumb-grab` first: the same grab of the
active app window (about 0.3 s, skipped on the home screen), so those cards have a picture too.

## Apps on their own origin

On by default since 2026-11-21 (`PHONE_APP_ORIGINS=0` in phone-server's environment turns it off). Every
in-page app except Agents and Mods (`SHELL_APPS` in shell/appport.mjs, the shell's own pages) loads from
`http://<id>.localhost:7778/apps/<id>/index.html` (shell/appport.mjs, the port held by phone-server.socket) in a
sandboxed `#appframe` (no `allow-top-navigation`); `GET /api/apps` names its `origin` and the `storage` keys the shell
copies over on its first open (theme/storage-in.html). The app has none of the shell's cookie or storage. Its `/api`
calls go through appport, only for the families its manifest's `"api"` lists, with the token and `X-Phone-App: <id>`,
so they never pass as the shell: the "shell only" routes (passwords, automations, messages, mods, Medical ID, the power
menu) refuse them. The Messages app keeps its conversations: appport also sends a key only phone-server knows, and
`appport.appCaller()` names the app from it. A page of 7777 opened by a navigation from another site (an app's frame
or popup going back to the shell's port) is refused, since it would run in the shell's origin. Checks:
`node --test shell/test/shellonly.test.mjs shell/test/appport.test.mjs shell/test/storagein.test.mjs`. An app's
manifest test fails when an app calls an `/api` family it does not list: add the family, or the app 403s on the phone. An
app made on the phone (not a built-in) also needs the owner's OK for private families (shell/app-access.mjs,
docs/APPS.md); appport waits for it before passing the call on and filters the app's events by it
(`node --test shell/test/app-access.test.mjs`).
The two talk over postMessage, with theme/app-bridge.js inside the app (the server adds its script tag with the
shell's origin in `data-shell`); each side checks the other's origin and window and names it as the target:
- Back: `{phone:"back"}`; inside, a focused text field lets go first, else `window.phoneBack()` runs; no answer in
  150 ms closes the app. The predictive back preview asks `{phone:"back-pending"}` when the finger lands.
- The status bar colour: the app sends `{phone:"color"}` (theme-color meta, else the colour at its top edge) at load
  and whenever the meta changes. The keyboard: the app sends `{phone:"focus", text}`, and the shell applies the
  kb-away and kb-stay rules from it.
- `/api/ui-text`: `{phone:"dump"}`, the app walks itself with theme/ui-walk.js (300 items, 80 characters) and the shell
  places the items at the frame's offset; no answer in 300 ms leaves the app out.
- Text selection: the bridge imports theme/textsel.js inside the app. Deep links (`#note=` and the rest) ride on the
  frame's URL as before; `{phone:"reload"}` and `{phone:"open-thread"}` replace the direct calls.
The harness runs both ways: `HARNESS_APPGATE=1 tools/harness/run` gives every app folder its own port in the mock
(the bridge injected, a frame-ancestors CSP, only `/theme/` and the app's folder served), and the `appgate` state
checks the frame, the colour, text selection, Back inside and out, and the dump.

Frame rate of an app on its own origin (2026-11-21). WebKit runs `requestAnimationFrame` at half the
panel rate in a cross-origin frame until that frame's own document has handled a user gesture
(`ThrottlingReason::NonInteractedCrossOriginFrame`, added in `Document::requestAnimationFrame`; WebKitGTK 2.54 has no
setting for it, and the iframe's `sandbox` or `allow` attributes do not change it). Only a mouse press or a key in the
frame's document counts. Touches are handled by the shell's top page, so swipes never lifted it, and a tap did through
its emulated mouse events: every app animated at 30 fps on the 60 Hz panel until the first tap inside it. The fix:
on each `#appframe` load of an own-origin app that is open and visible, app.js `frameActivate` focuses the frame (only
when nothing else in the shell has the focus) and posts `{op:"frame-activate"}`; `phone-shell.py frame_activate` sends
one F24 press and release through its `phone-keys` uinput keyboard, only while the home window is focused, the screen
is on and the lock screen is down. The app sees one `keydown`/`keyup` with `key: "F24"` (nothing binds it; xkb maps
KEY_F24 to F24) and gets transient activation, as a tap would give it. Hidden and closed frames get nothing (a closed
app is `about:blank` 1.5 s later) and keep WebKit's other throttles; widget frames stay at the half rate. phone-idled
ignores `phone-keys` (not a full keyboard) and `tools/phone-user-active` counts hardware interrupts, so the key is not
owner activity. Measured with the maintainer's unpublished notes at 60 Hz (Battery saver on), Maps `perf=watch:3`:
fresh open with no touch 29.9 fps (p50 33 ms) before, 59.8 (p50 17) after; after a swipe 29.9 before, 59.8 after;
reopened 29.9 before, 59.8-59.9 after. Web process CPU on home 10-20 s after closing Maps: 0.4%, against 0.8% with
no app opened.

## Live reload rules

The server watches `shell/ui`, `theme` and `apps` recursively. After a 300 ms quiet period
it sends `reload {path}` on `/api/events`.
- A path under `theme/` hot-swaps the stylesheet only (no page reload).
- Anything else sets a pending flag. The page reloads when the chat sheet is closed, the chat input
  is not focused, and neither the always-on view nor the lit lock screen is up (a new page starts
  without the AOD view, and the lock's backdrop loads late); checked every 2 s and at each `lock`
  event, so a reload held by the lock goes when the screen turns off. A running agent turn does not
  hold it. A reload closes an open app overlay.
- Edits to `server.mjs`, other `shell/*.mjs`, `phone-shell.py`, `rotate.py` and `hypr/` do NOT
  reload anything; restart the piece (below).
- The composer draft survives reloads (localStorage key `draft`). The two composers (`#prompt`, `#tr-input`) are textareas that grow to 5 lines, then scroll; Enter sends (the touch keyboard's key is labelled send), Shift+Enter adds a line on a hardware keyboard.

## Events on /api/events

`reload`, `thread`, `thread-deleted`, `turn`, `text`, `tool`, `thinking`, `status`, `error`, `done`, `queued`, `lock`, `unlock`, `switcher`,
`navigate`, `login`, `undone`, `notification`, `notification-closed`, `notification-state`, `tray`, `controls`.
Payloads in docs/API.md. The page uses one `EventSource` and
reconnects every 3 s if it drops. An app can open its own `EventSource("/api/events")`.

## Changing the UI safely

1. Read the section of `app.js` you touch (sections are marked by comments).
2. Colors, fonts and radii only through theme variables. Sizes as `calc(Npx * var(--u))`
   (spacing, icons, touch targets) and `calc(Npx * var(--t))` (font sizes). Touch targets at least 44 px. A control
   drawn smaller gets an invisible hit box instead: a transparent absolutely positioned `::before` (or `::after`) at
   least 44 x 44 px around it (style.css and overlay.css "44 px touch targets"); tools/harness counts it.
3. Save, wait a second, screenshot with `grim /tmp/s.png`, look at it.
4. Test with the keyboard up if you touched inputs (squeekboard covers the lower part of the screen).
5. If the page goes blank after an edit, the cause is almost always a JavaScript error in `app.js`
   or `settings.js`. Undo the last edit, or fetch the file (`curl -s $PHONE_API/app.js`) and look
   for the syntax slip. `node --check` works for `.mjs` files only.
6. Commit.

## Restarting each piece

| After editing | Command | Effect |
|---|---|---|
| `shell/ui/*`, `theme/*`, `apps/*` | nothing | page reloads or hot-swaps |
| `shell/*.mjs` | `systemctl --user restart phone-server` | A running turn keeps going in its own scope and is resumed by the new server. The page reconnects by itself |
| `phone-shell.py` | `systemctl --user restart phone-shell` | Home window flashes and reloads. Also needed for pill, edge and thumbnail changes |
| `rotate.py` | `systemctl --user restart phone-rotate` | |
| `notifyd.py` | `systemctl --user restart phone-notifyd` | Notifications reconnect by themselves; state is reloaded from `notifications.json` |
| overlay host (`OverlayHost` in `phone-shell.py`) | `systemctl --user restart phone-shell` | Home window, strip and overlay surface are rebuilt |
| `shell/ui/overlay.*` | nothing | the overlay page reloads itself on a `reload` event |
| `hypr/hyprland.lua` | `hyprctl reload` | Re-reads the config; resets the output transform until the next rotation event |
| `systemd/*.service` | `systemctl --user daemon-reload` then restart the unit | |

A phone-shell started with the panel off waits for it to light before it creates its views (journal:
"panel is off: the views wait for the screen"); the power key, a double tap or `hypr dpms on` (checked
every 2 s) ends the wait, and the home screen is up about 0.6 s later. Reason: the first WebKit view
probes `drmWaitVBlank`, which fails while the panel is off, and WebKit then drives every page from a
60 Hz timer for the life of the process (WebKitGTK 2.54 `DisplayVBlankMonitor`).
`vblank_ready()` in phone-shell.py makes the same probe.

Frame stats: `GET /api/ui-text` has `pager` (last settle) and `switcher` (last switcher motion: `kind`
open, x, kill, zoom or dismiss, `frames`, `ms`, `firstFrameMs`, `longestGapMs`, `gapsMs`). The overlay
logs one line per tray spring: `journalctl --user -u phone-shell | grep "tray spring"` (frames, ms, `wait` from the open
request to motion start, `first`, `late` = longest rAF callback delay, `timer` = frames run by the 50 ms fallback in
`kick()`, longest gap, every gap; a spring turned around mid-flight logs two lines). `port/tools/perf/trayprobe.sh` drives both trays and sums these up. Tray rules: nothing relayouts a tray while it moves (`whenStill()` in overlay.js holds renders and fetch results
until the spring rests), a tray keeps its layers (`.anim`) while open, the scrim has its own layer while a tray is
live, and the shade is rebuilt on open only when its data changed. What is left at the start of a spring is not the CPU
clock ramp but GPU buffer allocation on idle threads; `phone-boostd` (docs/POWER.md, "Touch boost")
moves phone-shell's threads to the big cores while a finger is down and for 1 s after the screen comes on. Springs that
start without a touch (POST /api/tray, a banner) are not boosted.

Why restarting the server stops you: agents are children of `phone-server`, and systemd's
default kill mode stops the whole control group (inferred from the unit file, not tested).
There is no way to run a second copy for testing because the port is fixed in `server.mjs`.
Run `node --check shell/server.mjs` before restarting, and have the last commit ready to revert.

## Pager and customize

**App Library** (`ui/library.js`, 2026-10-29, owner: "an app library on the far right page like iOS has"). The pager's
last page, past the last Apps page, with its own dot (a 2x2 grid). Every installed app is there, hidden ones and ones
in folders too: Suggestions (most used, from search.js's `sr.use` counts), Recently Added (`added` in `/api/apps`, the
creation time of the app's folder or .desktop file), then one box per category (`libCategory`: a manifest
`"category"`, the phone's own app ids, freedesktop Categories, then words in the id and name), the most used first.
A box with more than four apps shows three and a cluster that opens the category in the confirm sheet. The search
field swaps the boxes for an A to Z list, filtered by name (and by description words from three letters). Icons are
`button.app` with `_lib`, so the pager gives them the press look and a long press menu (Add to Home Screen for a hidden
app, App info, Uninstall). The page is full height like Agents and the dock fades out on it (`dockFade`). Its index is
`pageEls.length`: `lastPage()`, `pageCount()` and `onLib()` in app.js are the pager's bounds with it, and `render()`
keeps it on screen when Apps pages come or go (`libFollow`). Edit mode ends when the pager lands on it. It opens at the top every time (owner 2026-11-14): `shown()`, leaving the page and the page going hidden (an app opened from it) reset the scroll. The A to Z list's letter rail scrubs like iOS: a bubble with the big letter beside the finger, the rail letters near the finger swell and lean out (fisheye, smoothstep over 64u, off with reduce motion), the letter is chosen from the spans' real rects, and each new letter gives a `tick` haptic (the first a `tap`). Harness states
`pager-library` and `pager-library-search`.


**Pager** (`app.js`, "pager" section). Each page (the generated `.apage` sections and the App Library, `#page-lib`) is its
own viewport-sized, absolutely positioned layer with a permanent `will-change: transform`; JS moves
them with `translate3d(px)` while dragging, and after the release a spring run from
`requestAnimationFrame` settles them (`settleStep`, k 640, c 50: critically damped, 0.25 s response, no overshoot; the finger's speed is carried over up to 24 times the distance left per second, which a critically damped spring cannot overshoot).
A finger on pages that are still settling stops them where they are (iOS): the touch neither presses nor long-presses an icon, a drag continues from there (4 px slop instead of 10), and a lift without a drag settles on the nearest page. A flick from caught pages goes one page on from the page they were heading to (`g.caughtTo`), so quick flicks in a row each count one page (before 2026-10-22 a flick 15 ms after the last one lost a page); a slow drag from caught pages lands on the nearest page. A finger that rests before it lifts carries no flick speed (samples older than 60 ms are ignored). A rebuild of the pages in the middle of a drag or settle (`layoutPages`: an app installed, a layout saved elsewhere) no longer snaps them to the page, and `warmPages()` never runs under a finger drag (it put the page sliding in at 1% opacity for two frames). The Agents page catches up on its skipped labels and rows (`chat.agentsShown()`) when a finger lands on Apps 1, not when the drag starts (that cost the drag's first frames 27 to 32 ms). The hero card's live blur is on only while the pager rests on Agents (`heroBlur()`: off at drag start, on when the settle ends): turned on at the release it made the first settle frames 36 to 70 ms after a wake and was redone in every frame of the slide. Since then the blur is not on the card but on a pane of its size under it (`#ag-hero::before`, glass.css, a layer of its own) that `#ag-hero.blur` fades by opacity only (at 0 WebKit draws nothing for it); switching the card's own `backdrop-filter`, and the class on `<html>` that did it, repainted the whole card (396x333) in the first frames of every drag from Agents. The page dots keep a tiny layer each (`will-change`): the drag writes their opacity and scale and starts their transitions, which made them layers only then and repainted all of `#bottom` at the drag start. `#statusbar` and `#bottom` keep a compositing layer for good (`will-change: transform`): before, WebKit made them layers only while the full-height Agents page overlapped them, so every swipe between Agents and Apps 1 created, painted and dropped two layers. Tried and reverted: driving the page dots from the settle frame by frame (no transitions) added a layout per frame. Measured 2026-10-22 (homeprobe, 2 rounds): settle max gap 10 to 15 ms in every step (was up to 46, and 114 on one caught settle), settle into Agents right after a wake max 10 to 18 ms (was 43 to 70); open: the first drag after a wake still has p95 30 to 36 ms (offscreen pages repainted after the screen was off; a warm at unlock halved it in a test), and drags between Agents and Apps 1 ran p95 17 to 20 ms against 10 to 12 between Apps pages (the dock repainted on each opacity step of its fade, even with `will-change`; fixed with a scrubbed animation, Apps 1 to Agents now p95 10 to 15 ms; Agents to Apps 1 still 14 to 22, its first frames repaint the hero card and `#bottom`, not the dock; after #577, 8 rounds: p95 10 to 15 ms, median 10.5, against 12 to 23, median 15, in the same session before, and the Timeline of the drag has no hero or `#bottom` paint left; what still paints: the dock's own box once, as its fade crosses 0.5, the dots' 8 px layers, and Apps 2's page tiles, 360x402 and 360x201, as Apps 1 arrives from Agents; since then none of these: the dock leaves the touch area by a transform in its fade animation, the lit dot rests at 0.999, and a page two or more away rests at the screen's edge, +-pageW, in `placePages`, so WebKit keeps its tiles. The Timeline of Agents to Apps 1 went from 4 to 6 paints to one 36x152 strip, Apps 1 to Agents from 1 to 3 to none, drag p95 9 to 11 ms (one 14) in 12 drags). The page moves are written on every pointermove: batching them into one rAF write per frame halved the drag frame rate on the phone (p95 gap 13-26 ms to 37-48 ms), so do not do that.
Never put a CSS transition or animation on the pages' transform: in WebKitGTK 2.54 the end of an
accelerated transform transition shows one frame of the pages back at the release position, about
100 ms after the slide looks done (the "icons flash" bug, found 2026-10-16 by matching recorded flash
frames to the release positions). `GET /api/ui-text` reports the last settle as `pager`
(`settleFrames`, `settleMs`, `firstFrameMs`, `longestGapMs`; 80 to 100 fps measured). The old single 200%
wide track was only rasterized for its visible part, so the neighbouring page was painted late and
tiles were redone when a slide ended, which showed as icons flashing on a command-mode panel.
Rules for anyone touching the pages: never toggle `will-change`, never add `filter`,
`backdrop-filter`, `content-visibility` or opacity animations to a page or its parents, keep images
sized by CSS and decoded before they are shown. `warmPages()` keeps offscreen pages painted (1%
opacity for two frames after their content changes) and a full-screen invisible repaint after each
settle makes the panel receive the final frame.

**Customize and wallpaper** (`ui/customize.js`). Settings > Appearance > Wallpaper and > Home screen are built by its
`wallpaperControls` and `iconControls`; Home's edit mode opens those pages. The Home screen page's icon style picker shows
each style (Original, Tinted, Dark, Glass) on three of the owner's own icons (docs/ICONS.md "Icon styles"). `applyAppearance()` runs at start and on every `appearance` event: it sets `data-icon-style`
and `data-icon-shape` on `<html>` and `--wallpaper` (dim layer plus image, set after the image was
decoded once). Blur uses a 96 px wide canvas copy drawn once and shown by the static `#wall`
element, so nothing is filtered while pages move. The lock screen uses `--wallpaper` too and is never
blurred. The Home page zooms to 90% behind the sheet (`body.cz #app`, transform only).
