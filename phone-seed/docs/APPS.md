# Building apps

Verified against `shell/server.mjs` (`apps()`, static serving), `shell/ui/app.js` (app
overlay), `apps/notes/`.

## Web apps (the default)

A web app is a folder under `apps/` containing a manifest and a page. No build step.

```
apps/
  timer/
    manifest.json
    index.html      (plus any css, js, images next to it)
```

`manifest.json`:

```json
{"name": "Timer", "icon": "icon.png", "color": "#f5c542", "description": "Kitchen timer."}
```

| Field | Meaning |
|---|---|
| `name` | Label under the tile |
| `icon` | `"stock:<id>"` (a stock image from `theme/icons/`), or a png/webp/jpg in the app folder (`"icon.png"`, full bleed square, the shell clips it to the icon shape). Optional `"iconMono": "icon-mono.png"` (white symbol on transparent) for themed icons. An emoji still loads but shows as a first-letter tile |
| `color` | Hex color (used by the launch effect and web apps) |
| `description` | One sentence |
| `home` | Optional. `false`: a layout that has never seen the app puts it in the App Library only, not on a Home page. The owner can still add it to Home; a saved place wins after that. No stock app uses it now (Mods did until 2026-11-27) |

The folder name is the app id and the URL: `http://127.0.0.1:7777/apps/<id>/index.html`.
`GET /api/apps` returns `[{id, ...manifest}]`. A folder without a valid `manifest.json` is
ignored. Saving a file under `apps/` redraws the Apps grid, and an open app reloads in place.

How it opens: tapping the tile loads the page in a full-screen iframe on top of the home
screen (`app.js`: `$("appframe").src = "/apps/<id>/index.html"`). A left-edge swipe or a
flick up on the home pill closes it. Because it is an iframe, absolute paths like `/api/...`
and `/theme/...` work, and the app shares the origin `127.0.0.1:7777` with the home screen.

### Start with app-new, finish with app-check

```sh
~/phone/bin/app-new timer --name "Timer" --color "#ff9f0a" --description "Kitchen timer."
~/phone/bin/app-new habits --name "Habits" --widget            # plus a home widget (small; --widget wide for wide)
# edit apps/timer/index.html, app.js and style.css: keep the kit header and the theme links
~/phone/bin/app-check ~/phone/apps/timer --render                # must print ok (exit 0); prints a screenshot path
```

`app-new` writes a working app: the manifest, the skeleton head below with the app kit (`/theme/app-kit.css` and
`app-kit.js`: header with a large title, Back, sheets, toast), an empty state, a list kept in `localStorage` under
`"<id>."`, and `icon.png` plus `icon-mono.png` (the app's initial in dots on its colour, on the icon grid; replace them
with a better raster icon if you can, docs/ICONS.md). With `--widget` it adds `widget.html` (follows the card's `ink`,
posts `widget-ready`) and a `widgets` entry whose tap opens this app. Pick a colour that is not already another
app's. The id is the folder name: lower case letters, digits and dashes.

`app-check DIR` runs design-lint's static checks (manifest, icon grid, theme and kit links, no CDN or remote load, no
`alert`/`confirm`/`prompt`, no SVG, theme colours, type scale) and its own: no em dash in any text, no `fetch` to
the internet, a widget page that posts `widget-ready`, uses no fetch or storage and whose tap opens its own app, each
widget source's family in `"api"`, no tap target set under 44 px, no hover-only or right-click controls. Errors must
be fixed; warnings are worth fixing.

`--render` adds the look: it opens the app in headless Chromium on `127.0.0.1:7777` with the server's token
(so the theme and `/api/*` load as on the phone), at the phone's 412x919 CSS px, and prints
`render <id>: /tmp/app-check-<id>.png (...) shows: "<the text on the page>"`. Uncaught page errors and missing app
files are errors; console errors, failed API loads, sideways scroll and a blank page are warnings. It takes about
10 s, never touches the screen and works while the phone is locked. The `app_check` phone tool and
`POST /api/apps/check {id}` run the same and hand back the picture. It only loads the page (no taps); the app's
startup code runs for real.

Finish rule: run `app-check --render` and fix its errors; once it prints ok, look at the screenshot once (a model
that cannot read images reads the `shows:` text instead), commit, and give your answer. That is the whole check: the
owner is waiting. Do not write your own headless browser, Chromium, Playwright or CDP scripts, and do not loop on
screenshots. If the phone is locked, finish anyway and say the app is ready to open. If the render could not run
(it says why), open the app (`POST /api/navigate {"view":"app","app":"<id>"}`) and look with grim (AGENTS.md rule 3)
once, or say that is left to check.

An app made on the phone (in `~/.local/share/phone/apps`, not a built-in) asks the owner before it uses private data
(shell/app-access.mjs): the first call to one of `photos`, `shots`, `contacts`, `calls`, `messages`, `files`,
`storage`, `notes`, `calendar`, `reminders`, `recorder`, `camera` or `cellular` shows one sheet, "Allow <name> to use Photos and
Notes?", naming every such family the manifest's `"api"` lists. The call waits for the answer (up to 45 s); Don't
allow, or no answer, gives `403 {code:"app-permission"}`, and the app's event stream leaves those families out. Handle
that 403 with an empty state that says so. A family added to the manifest later asks again, for itself. The owner
changes the answers in Settings, Privacy, App access. Location has its own question (docs/GPS.md "Permissions").

`cellular` (`GET /api/cellular`, the `cellular` event: SIM state, operator, signal, network type; never an IMSI or ICCID)
is read-only for apps: its POST routes answer 403 from an app's origin, because changing the mobile network is
Settings' job. Apps may navigate home, back, to their own Location and Notifications settings, and these hand-offs
(shell/appport.mjs `HANDOFF`, `SETTINGS_OF`): Phone opens Messages with `{view: "app", app: "messages", link:
"to=<number>"}` (a number only, `+` written `%2B`), and Phone and Messages open Settings > Cellular (`{view:
"settings", section: "mobile"}`) to unlock a SIM.

Copying an existing app (`cp -r ~/phone/apps/notes ~/phone/apps/timer`) still works for a big app that is close to
one we have, but it carries that app's code and storage keys along; start small with `app-new` otherwise.

Skeleton head for every app (this is what makes it follow the theme):

```html
<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Timer</title>
<link rel="stylesheet" href="/theme/fonts.css">
<link rel="stylesheet" href="/theme/theme.css">
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font-family: var(--font); }
</style>
</head><body>...</body></html>
```

### Theme variables to use

Never hard-code colors, fonts or radii. Main ones: `--bg`, `--surface`, `--surface-2`,
`--card`, `--border`, `--text`, `--text-dim`, `--accent`, `--accent-text` (text on an accent
background), `--danger`, `--ok`, `--radius`, `--radius-sm`, `--radius-pill`, `--font`,
`--font-mono`. Full list in docs/THEMES.md. The theme changes at runtime; the stylesheet
link is reloaded for the home page only, so an open app picks up a new theme on its next load.
Fonts: Geist and Geist Mono come from `/theme/fonts.css`; no CDNs, no remote fonts.

### Size and touch rules

- Screen is 450x1005 CSS px at the default display size, portrait on the home screen. Apps
  can rotate when the owner enables auto-rotate, so avoid fixed widths.
- Touch targets at least 44 px. No hover-only controls. No right click. Use `<button>`.
- The on-screen keyboard (phone-osk) covers the lower part of the screen when an input is
  focused. Put inputs near the top of the page or call `el.scrollIntoView({block:"center"})` on focus.
- The home screen itself scales sizes with `--u` and `--t` variables; apps can ignore them.
  The owner's text size setting also reaches GTK apps, not web pages.
- Offline first: no network calls unless the feature is explicitly about the network.

### Talking to the phone from an app

Call the local API with `fetch("/api/...")` (docs/API.md). Examples:

```js
const bat = await (await fetch("/api/battery")).json();           // {capacity, status, ...}
await fetch("/api/brightness", {method:"POST", body: JSON.stringify({value: 60})});
const es = new EventSource("/api/events");                         // live events
```

POST bodies are parsed as JSON regardless of the content-type header.

### Storing data

| Option | Use for | Caveats |
|---|---|---|
| `localStorage` | Small settings (the Notes app used it for its one note until 2026-10-29) | One origin is shared by every app and the home screen, so prefix keys (`timer.alarms`). It lives in the WebKit profile under `~/.local/share` or `~/.cache`; whether a snapshot undo rewinds it depends on where WebKit stores it (UNVERIFIED). Wrap access in try/catch like `apps/photos` does |
| A JSON file through a tiny API route | Data that should survive and be inspectable | Needs a server change (below) |
| IndexedDB | Larger structured data | Same origin sharing and the same location caveat as localStorage |

There is no built-in route for an app to write files. The cleanest add is a module that
stores one JSON file per app at the top of `~/.local/share/phone/apps/` (not inside the app's folder: undo of a turn
journals the app folders themselves, docs/SYSTEM.md; excluded from snapshots, so an
undo does not wipe user data). Create `shell/store.mjs`:

```js
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR, readJSON, writeJSON } from "./util.mjs";

const DIR = path.join(STATE_DIR, "apps");
fs.mkdirSync(DIR, { recursive: true });

// GET /api/store/<app> -> stored object. POST /api/store/<app> {...} replaces it.
export async function handle(p, method, body) {
  const m = p.match(/^\/api\/store\/([\w-]+)$/);
  if (!m) return undefined;
  const file = path.join(DIR, m[1] + ".json");
  if (method === "POST") { writeJSON(file, body); return { ok: true }; }
  return readJSON(file, {});
}
```

Then in `server.mjs` add `import * as store from "./store.mjs";` and put `store` in the
`MODULES` array, run `node --check shell/store.mjs`, commit, and restart the server last
(docs/SHELL.md). Check that `/api/store/` is not already taken by another agent's change.

### Home widgets

An app can offer widgets for the home screen. They sit in the Apps grid like iOS and Android widgets, as blocks
of icon cells, and the owner adds, moves, resizes and removes them in edit mode. **Every widget follows the OS
standard in docs/WIDGETS.md**: read it before you build one. Start with `bin/app-new <id> --widget`, which
scaffolds a widget that already meets it, and finish with `bin/app-check apps/<id> --render`: it refuses a widget
with no declared sizes, a page that scrolls or spills, no tap target, or fetch/storage in the page.

Add `"widgets"` to the manifest and a `widget.html` next to it:

```json
"api": ["calendar"],
"widgets": [{"id": "next", "name": "Up next", "sizes": ["small", "medium", "large"], "page": "widget.html",
             "app": "calendar", "sources": ["calendar.next"], "tap": {"view": "app", "app": "calendar"}}]
```

`sizes` lists the sizes the widget draws: `small` (2 by 2 cells), `medium` (4 by 2), `large` (4 by 4). Declare two
or more when you can; the owner picks among them. One page serves every size: the message below says which. The old
`"size": "small" | "wide"` still loads (wide is medium) but app-check warns. `tap` is where a tap on the card goes, a
`/api/navigate` body opening this app.

The page runs in a sandboxed frame with its own empty origin: no cookie, no `fetch` to the API, no
localStorage, and it takes no touches. The home screen reads for it and posts one message:

```js
addEventListener("message", (e) => {
  if (!e.data || e.data.type !== "widget-data") return;
  const { ink, data, size } = e.data; // ink: {text, dim, accent, font}, the card's colours on this wallpaper
  // size: "small" | "medium" | "large" (also cols, rows and the card's w and h in CSS px): lay out for it
  document.body.dataset.size = size;
  // data.next, data.glance, data.now: one key per source, the part after the dot
});
parent.postMessage({ type: "widget-ready" }, "*");
```

Use the `ink` colours and a transparent background, so the text stays readable on the card. Set `overflow: hidden`
on html and body and fit every declared size (`body[data-size="large"] ...`): the card never scrolls. A source that has
no answer yet is missing from `data` (show nothing); one with nothing to show is `null`.

| Source | Needs `"api"` | Value | Refresh |
|---|---|---|---|
| `calendar.next` | `calendar` | `{at, days: 14, events: [{title, allDay, start, end, t, t2, color, location}]}`, the next 12 | when an event changes, else every 10 min |
| `notes.glance` | `notes` | `{at, count, note: {title, preview, pin, m} or null}`, the pinned note, else the latest | when a note changes, else every 10 min |
| `media.now` | `media` | `{player, playing, title, artist}` or `null` | live while the card is on screen |

A source works only when the manifest's `"api"` lists its family. There is no refresh while the screen is off.
A new source or action is a line in `WIDGET_SOURCES` or `WIDGET_ACTIONS` in `shell/ui/app.js`: keep it read
only and short (a glance, not a list of everything).

Buttons: the page cannot be touched, so it tells the home screen where a button is, and the home screen runs
the action the manifest names for it. Manifest: `"actions": {"toggle": "media.play-pause"}`. Page, after every
layout change: `parent.postMessage({type: "widget-hot", rects: [{id: "toggle", x, y, w, h}]}, "*")` in the
page's own CSS px (at most 4, each at least 44 px). A tap inside a rect runs the action; a tap anywhere else
opens the app. The only action today is `media.play-pause`. Working examples: `apps/calendar/widget.html`,
`apps/notes/widget.html`, `apps/player/widget.html`.

## Native apps

Use a native app when you need things a web page cannot do: heavy graphics, direct hardware,
a terminal UI. Any Wayland program works: GTK4 (`python-gobject`, `gtk4` are installed),
`foot` for terminal programs, the default browser (docs/BROWSER.md) for a website.

Launch it on its own workspace the same way the server does:

```sh
~/phone/bin/hypr exec foot -T Htop htop
```

Native windows get the status bar, the home indicator pill (swipe up for home) and the back edges. They appear in
`GET /api/windows` and the app switcher.

To give a native app a tile in the Apps grid, add `apps/<id>/manifest.json` with an `exec`
field (no index.html needed):

```json
{"name": "Chromium", "iconName": "chromium", "color": "#4285F4", "exec": "chromium", "class": "chromium"}
```

| Field | Meaning |
|---|---|
| `exec` | Command line to start it (run through `~/phone/bin/hypr exec`, so it gets its own workspace) |
| `iconName` | Freedesktop icon name: the app's OWN icon from the system icon theme (never one we draw). Without it, `class` is tried against the `.desktop` files |
| `class` | Optional window class (`hyprctl clients`): a running window is focused instead of starting a second copy |

Tapping the tile calls `POST /api/open {app: "<id>"}`. `POST /api/open` also launches
`terminal`, `browser`, `settings`, `files` or an http(s) `url`.

Windows and the compositor (`hypr/hyprland.lua`): the layout is monocle, so every window
fills the screen between the status bar and the home pill (no gaps, borders or rounding) and a second window of
the same app does not split it. Dialogs float, centered, capped to about 94% x 70% of the
screen. The session environment sets `GDK_BACKEND=wayland,x11`, `QT_QPA_PLATFORM=wayland;xcb`,
`QT_WAYLAND_DISABLE_WINDOWDECORATION=1`, `ELECTRON_OZONE_PLATFORM_HINT=auto`,
`MOZ_ENABLE_WAYLAND=1` and `SDL_VIDEODRIVER=wayland,x11`, so GTK, Qt, Electron and SDL apps use
Wayland. Qt needs `qt5-wayland` or `qt6-wayland` (installed). XWayland apps are scaled up by
Hyprland (right size, slightly soft). Text fields in native apps raise the on-screen keyboard
(phone-osk, text-input-v3); it reserves its own space, so the window shrinks above it. Gestures for
native apps: bottom pill (home, switcher, previous/next), left edge (back), see docs/SHELL.md.
A native app should handle Escape (or Alt+Left in a browser) as "back".

Firefox and its phone config (mobile-config-firefox) were removed 2026-11-21; Firefox is in Bazaar/Flathub.

### Icons

Icons are raster images, never SVG strings. `GET /api/appicon?app=<id>` | `?class=<window class>` |
`?name=<icon name>` (+ `&mono=1`, `&size=px`) returns the image (shell/icons.mjs); stock icons are
`theme/icons/<id>.png` and `<id>-mono.png` (settings, files, terminal, notes, weather, calculator, clock,
music, photos, camera, calendar, messages, phone, contacts, mail, store, browser, app).
In `app.js`, `appIcon({stock|app|cls|name, ...})` builds the icon element, shaped by
`data-icon-shape` and `data-icon-style` on `<html>`; a missing image falls back to `app.png`, then to a
first-letter tile. Third-party apps keep their own icon (class or `.desktop` `Icon=`).

### Installed apps in the grid

Every `.desktop` file in `/usr/share/applications`, `~/.local/share/applications` and the Flatpak export
dirs (not `NoDisplay`, not `Terminal=true`) is listed with its own icon and launched through its `Exec=`
line; a running window of its `StartupWMClass` is focused instead. Apps installed from inside a browser
("Install Site as Web Application", Chromium "Install") appear the same way. A manifest with the same
program or class hides the duplicate. List of recommended phone apps: docs/MOBILE-APPS.md.

## Web apps on the home screen

Add one from the browser's menu > "Add to Home screen" (reads the site's web manifest in the
page itself: name, start_url, scope, theme colour). The Apps page has no "Add site" tile any more (owner
2026-10-21). The server (`shell/webapps.mjs`) picks the name (`og:site_name`, web manifest, `<title>`), the theme color
and the best icon (web manifest icons, then `apple-touch-icon`, then favicon; the largest square raster wins,
about 144 to 512 px) and writes `apps/<id>/manifest.json`:

```json
{"type": "webapp", "name": "GitHub", "url": "https://github.com/", "icon": "icon.png",
 "themeColor": "#1e2327", "browser": "chromium", "shared": true, "scope": "https://github.com/",
 "appKey": "<16 hex chars>"}
```

plus the icon next to it (the shell puts it on the same squircle plate as every icon, shell/iconplate.mjs).
`themeColor` is only the first guess for the status bar: while the app runs the bar follows the page's own
colour (docs/BROWSER.md "Status bar colour").
Tapping the tile opens the site in its own window with no browser bars, on its own workspace:

| Manifest | Command | Window class |
|---|---|---|
| `"shared": true` (every new one, and the stock ones since 2026-10-17) | `env CHROME_DESKTOP=phone-browser.desktop /usr/lib/chromium/chromium <flags> --user-data-dir=~/.local/share/phone/browser/chromium --app=<url>`: the browser's own profile and process | `chrome-<host>_<path, / as _>-Default`, e.g. `chrome-m.youtube.com__-Default` |
| Chromium without `shared` (older) | `env CHROME_DESKTOP=phone-webapp-<id>.desktop /usr/lib/chromium/chromium <CHROMIUM_APP_FLAGS> --user-data-dir=~/.local/share/phone/webapps/<id>/chromium --app=<url>` | same pattern |

A shared web app has the browser's login: sign in once, in the browser or in any app, and every one of them
is signed in. `scope` (optional) limits which links the app takes: `POST /api/open {url}` sends a link to the
app whose scope (else host) matches, longest first; links an app opens in a new window go to the app for that
site or to a browser tab. The server writes a hidden `~/.local/share/applications/phone-webapp-<id>.desktop`
(name, icon, `StartupWMClass`) so the switcher shows the app's icon. A web app is focused if its window is
already open. Details, memory and power: docs/BROWSER.md.

Google Voice (`apps/voice`) is a shared web app that is also a call provider: its calls ring, show and are answered
through the phone's call framework and the Phone app (`apps/phone`); permissions come from the Chromium policy.
The release image does not preinstall it (build-rootfs.sh drops `apps/voice`): add voice.google.com from the
Browser with Add to Home Screen and the framework picks it up. docs/CALLS.md.

Long press: Open, App info (URL and window class), Remove. Remove deletes `apps/<id>/` and the `.desktop`
file. A shared app's site data and login stay in the browser's profile; an older app's own profile goes with it,
except one kept from before the move to the shared profile (`"oldProfile"`). Removable
`~/.local/share/applications` launchers show up by themselves and can be removed from the same menu.

Routes: `POST /api/webapps/inspect {url, icons?, themeColor?, background?}` returns `{name, themeColor, icon (data URI),
iconToken, iconGenerated, url}` (icons: the ones the browser read in the page; with no usable icon it makes one from
the name's first letter); `POST /api/webapps/add {url, name, themeColor, iconToken, scope?, background?, shared?}`
creates the app (`background`: the manifest's background_color, the colour the app opens in; `shared` defaults
to true when the phone browser is installed); `POST /api/webapps/route {url}` returns `{app, name, url}` or
`{app: null}`: the web app that takes that link.

Rules for native apps: touch-sized controls (44 px or the GTK equivalent), no assumption of a
keyboard, rotate cleanly, and exit when closed. Put the source in `~/phone/apps/<id>/` or
`~/phone/bin/` so it is in the repo and undoable. A folder under `apps/` that has no
`manifest.json` is ignored by the grid, so it is a safe place for native app source.

## Background services

For something that should run without a window (a sync job, a sensor logger, a small server):

1. Write the program under `~/phone/bin/` or `~/phone/services/<name>/`.
2. Create `~/.config/systemd/user/<name>.service` (docs/RECIPES.md has a full example),
   `systemctl --user daemon-reload`, `systemctl --user enable --now <name>`.
3. Give it `Restart=on-failure`, log to the journal (stdout), and keep memory small, the phone has 8 GB shared with Hyprland, WebKit and an agent.
4. For a scheduled job use a user timer instead of a loop (recipes).
5. To tell the owner something happened, `POST /api/navigate` to a settings section, or
   write status that an app shows, or send a notification (docs/APPS.md, "Notifications", `notify-send` or `~/phone/bin/notify`).

User units run only while the session is running (it autologins at boot). Use `loginctl
enable-linger <user>` only if a service must run without a session (UNVERIFIED that the
guard allows it; `loginctl` is not on its deny list).

## Notifications

Any app, script or agent can notify the owner. The system owns the look (banner over every app,
notification center with groups, swipe to dismiss, Do Not Disturb, per-app mute); an app only
sends data. Pick the way that fits:

| Way | Use for |
|---|---|
| `notify-send -a App "Title" "Body"` | shell scripts, anything with libnotify. `-u low|normal|critical`, `-i icon`, `-t ms`, `-A key=Label` (with `-w` it waits and prints the key) |
| `~/phone/bin/notify` | the same plus `-r ID` update, `--progress`, `--reply`, `--tag`, `--navigate`, `list`, `dismiss`, `dnd` (docs/RECIPES.md) |
| D-Bus `org.freedesktop.Notifications.Notify` | GTK, Qt, Python (`Gio`), Node (needs a D-Bus library), Firefox web notifications |
| `POST /api/notifications/send` | web apps (`fetch("/api/notifications/send", {method:"POST", body: JSON.stringify({app:"Timer", title:"Done", actions:[{key:"again",label:"Again"}]})})`) |

How a notification behaves:
- Name the app (`-a`, `app_name`, or the `desktop-entry` hint). Notifications of one app group
  together, and a tap on one with no `default` action focuses that app's window by class.
- Update instead of repeating: keep the id from `Notify` and pass it as `replaces_id` (`-r`), or send
  the same `tag` (hint `x-canonical-private-synchronous`). A progress bar is the `value` hint (0-100);
  progress updates do not pop a new banner.
- Buttons: up to four actions. Action key `default` is what a tap does. Listen for the D-Bus signal
  `ActionInvoked(id, key)`, or run `notify -w`, or in a web app keep an `EventSource("/api/events")`
  and watch `notification-closed` (reason 2 is the owner dismissing it) or poll
  `GET /api/notifications`. Action invoked closes the notification unless `resident` is set.
- Inline reply: add an action with key `inline-reply` (KDE style). The answer arrives as the signal
  `NotificationReplied(id, text)`.
- `urgency` low: shade only. normal: banner for 5 s. critical: banner until dismissed, ignores Do
  Not Disturb; use it only for things the owner must see. `transient` removes it after the banner.
  A positive `expire_timeout` removes it after that time.
- Body markup: `<b> <i> <u> <br> <a href="https://...">`; everything else shows as text.
- Icons: `app_icon` is an icon theme name, a file path, or `/theme/...`; `image-data` and
  `image-path` hints show a picture on the card.
- Per-app settings: the owner can long press any card in the shade (or swipe it a little) and change, for your app, Allow notifications, Pop on screen (banner), Vibrate and Show on lock screen, or pick Silent (no banner, no vibration). Allow off means your notifications are dropped, so do not rely on one reaching the owner for anything critical; check `GET /api/notifications/apps` if it matters. Use one stable `desktop-entry` or app name, since settings are kept per app id. Progress updates, repeats of the same text and `transient` ones do not vibrate. The owner can also snooze a card; it comes back later with the same id.
- Do not notify for every step of a job: one at the end, one on failure.


## Agents app (apps/agents, shell/ui/chat.js)

Where the agents live: chats with Claude Code, Codex and the others, what is working now, recent chats and History. It
began as a copy of the home screen's far left Agents page (2026-10-29); the page went on 2026-11-14 (owner: "remove that
and work on the actual agents app itself to be way better"), so the app is now the only one. One implementation:
`apps/agents/index.html` carries the markup (the ids chat.js and style.css know: `#page-main`, the thread view
`#transcript`, the picker sheet `#csheet`, `#popup`), loads the home page's `/style.css`, `/trays.css`, `/glass.css`, and
`apps/agents/main.js` runs `createChat` and `chatHelpers` from `/chat.js` (nothing is copied). `app.css` drops the status
bar and dock offsets, makes the thread view the whole frame and styles the header's More button and the empty states.
Layout and behaviour: docs/SHELL.md "Gestures", the "Agents app layout" paragraph.
- Events reach the app through the home page's one `/api/events` stream (`phone-event` and `phone-events-open` on the
  parent window; opened on its own the page opens its own stream). `name` events retitle it (theme/name.js).
- Borrowed from the home page (`window.parent.phoneAgentsHost`, app.js): haptics, toasts, the spring easing, Settings
  (Agent settings, Sign in) and the undo confirm sheet, so Undo last change (More menu, or beside Recent) is the full
  undo with its confirm. Opened on its own (a desktop browser) those say so in a toast.
- Status bar: `<meta name="theme-color">` is set to the theme `--bg`.
- Keyboard: the home window shrinks under phone-osk and the frame with it; the thread view's composer sits at the bottom
  of the frame, the hero composer at the top, so neither is covered. Back (`window.phoneBack`) closes, in order, the
  popup, the History sheet, the thread view; then Back closes the app. A hardware keyboard: Escape, "/" and Ctrl+N.
- Opening it: `POST /api/navigate {"view":"agents"}` or `{"view":"app","app":"agents"}`; with `"thread":"<id>"` that
  chat (an app already open switches in place through `window.phoneOpenThread`, else the frame loads `#thread=<id>`);
  `{"view":"transcript"}` the latest chat (`#latest`). The "Done: ..." (or "Stopped: why") notification of an agent turn opens its chat.
  `window.phoneOpenThread` doubles as app.js's sign that main.js has run (`composeToAgents`): keep it set after the
  event listener.
- The harness states `agents-app*` (port/tools/harness, the app in the home page's frame) and `agents-voice` are the check.
  chat.js must stay mountable twice (no module-level state; each instance reads its own `document`): the home page
  still mounts it without page markup for the thread sheet and the event stream.

## Mods app (apps/mods, shell/mods.mjs)

Where the owner manages mods, the personal look tweaks the agents make instead of editing stock files: Stock look (pause
every mod), each mod with what it changes and its switch, a page per mod (the request that made it, its CSS, Duplicate,
Save to Downloads, Share, Delete), New mod (the ask sheet with "Make a mod that "), Import from Downloads or pasted text.
On Home like any app (owner 2026-11-27; it was App Library only before); Settings > Appearance > Mods opens it too. Runs on the shell's
origin. Details: docs/MODS.md "The Mods app".

## Weather app (apps/weather, shell/weather.mjs)

Stock Weather app. The page only talks to the local server; the server fetches Open-Meteo (forecast,
air quality, geocoding, no key) and an IP lookup (ipinfo.io, then wttr.in, both over HTTPS, only with Location on) for "My Location". Data is
requested in metric and converted in the page (default F and mph, toggle in the places list).
Severe weather alerts: the US National Weather Service's active alerts for each place (api.weather.gov, no
key; outside the US there are none) show as cards under the place's name, the most severe first, and a tap shows what to
do and the full text. Every 15 minutes the server checks My Location (never starting the GPS; only while Weather uses
it and may) and the saved places, and notifies under calm rules (2026-11-25, `planAlerts()` in `shell/weather.mjs`,
tested in `shell/test/wxalerts.test.mjs`; the ledger is `weather-alerts.json`):
- Warnings (Extreme, Severe) notify by default; advisories (Moderate) are off by default and only for My Location;
  Minor ones never. Switches: "Notify for warnings" and "Notify for advisories" in the app's settings.
- One event is one alert: NWS updates and segments (new ids) of the same warning, and the same event from the same office
  at a second place, notify once.
- Sound only for something new: not seen at that place in 6 hours and not notified in 12 (cooldown), or worse than before.
  Everything else is a silent update of the place's one notification (tag `wx-<place>`), only while it is still in the
  list; it is taken away when the alerts end. At most one alerting notification per check.
- Only life-threatening events (tornado, flash flood, extreme wind, tsunami, evacuation and the like, or Extreme and
  Immediate) are critical (the banner that stays and breaks through Do Not Disturb). Other warnings are normal (5 s
  banner, held by Do Not Disturb, its schedule and Focus), advisories low (list only). A tap opens that place.

The app's settings (under the places list): "Use my current location" (`useHere`, on by default). While it is on and
Weather may use the location, My Location is the first page and the app opens on it (a link from the home widget still
wins). Location off, or Weather not allowed: the page is left out when there are saved places (else it says why), and
the row (or the page's "Use my current location" button) walks through it with the phone's own screens: Settings >
Location for the switch, Settings > Location with Weather's row open for a refusal, the phone's permission sheet when
not decided yet; back in Weather it reads the settings again and goes to My Location. Turning the row off leaves only
the saved places. Also "Weather alerts" (all NWS lookups), the two notify switches, and "Banners, sounds and lock
screen" (Settings > Notifications > Weather). Apps may now navigate to their own Settings > Location and
Notifications pages (`shell/appport.mjs`).

Routes: `GET /api/weather?lat=&lon=` (or `?city=<saved id>`, or nothing for the IP location),
`GET /api/weather/search?q=`, `GET /api/weather/places`, `POST /api/weather/places` with any of
`{add:{name,region,lat,lon}}`, `{remove:id}`, `{order:[ids]}`, `{units:"us"|"metric"}`. Saved places and
units: `~/.local/share/phone/weather.json`. Forecasts are cached 15 min in memory and the last ones on
disk (`weather-cache.json`); offline the app shows them with an "Offline, data from X ago" note.
GPS hook: pass `lat` and `lon` from a future location service as the My Location query.

Condition glyphs are CSS shapes. Drop PNGs named `apps/weather/img/<kind>.png` (clear-day, clear-night,
partly-cloudy-day, partly-cloudy-night, cloudy, fog, drizzle, rain, heavy-rain, thunder, snow, sleet,
wind) and the app uses them instead, per kind.

Precipitation for the next two hours: `weather.mjs` also asks Open-Meteo for `minutely_15` precipitation (8
slots, returned as `minutely`). The "Next 2 hours" card (bars, when it starts or stops) shows only when some is
coming, as the first card under the alerts. In the places list every saved place except the first has an up arrow to
reorder it (`order`).

Layout (polish of 2026-11-18, compared with Apple Weather and Pixel Weather): the hero has the place, the temperature,
the condition, H and L, "Feels like" when it differs by 3 degrees or more, and an "Offline" or "Not updated" pill when
the answer is over an hour old. The hourly strip carries sunrise and sunset at their minute. 10-day rows stack the rain
chance under the glyph (as iOS does) and a tap opens the day's details (conditions, rain, wind and gusts, UV, sunrise,
sunset, feels like). Tiles: UV, sunset or sunrise, wind (speed in the dial, direction in words), precipitation, feels
like, humidity, visibility, pressure, moon (phase drawn from the mean synodic month, no network) and air quality.
Pull down on a page (below the shade's top band) to refresh it. Text follows Settings > Text size (`--ts`, up to 130%
for reading text; `--ts2`, up to 115% for the dense rows and tile numbers; the big temperature only by screen width),
so nothing overflows at Largest display size (320 px). Cold open: the places list, units and each place's last
forecast are kept in the app's localStorage (`weather.boot`, `weather.d.<id>`, used for 12 hours), so the page left
last time paints at once with no skeleton; the skeleton otherwise has the hero's real line heights. The particle sky
stops while the page is hidden and is one still frame with Reduce motion. Harness: `--state weather-scale` (320 px at
130% and 150%, 450 px at 100%).

Consistency: the status bar and lock screen line (`nowTemp`) and the home widget (`/api/device/weather`) read the
same forecast cache and units as the app, and use the same sentence-case condition words.

## Clock app (apps/clock, shell/alarms.mjs, shell/alarmd.py)

Tabs: Alarms, World, Timer, Stopwatch. Alarms have repeat days, a label, an optional sound with a preview, and
"Skip next ring" for repeating ones (`skipUntil`, honoured by phone-alarmd). The gear opens alarm settings
(snooze length, volume, default sound, vibration, ring duration), which share the Settings > Alarms values.
World clock: the phone's own zone first, then saved cities (IANA zones from `Intl`, name from the zone id), each
with the time difference, "Tomorrow" or "Yesterday", and a sun or moon for day or night. Timers can carry a
label and several run at once. The stopwatch marks the best and worst lap. The ringing view shows the date and
time with Snooze and Stop. Reduce motion is respected. Sounds: with the GNOME Clocks package gone, alarmd
looks in `/usr/share/sounds/gnome/default/alarms` and then `/usr/share/sounds/freedesktop/stereo`.
Bedtime: a card above the alarms with the sleep and wake times and the nights it is for;
its sheet sets them, the reminder before bedtime (off, 15 min, 30 min, 1 h) and the nights. The server
(`POST /api/alarms/bedtime`) keeps a wake-up alarm of its own (id `bedtime`, out of the list, ringing the mornings after
the chosen nights with the alarm sound), posts the reminder through a wake-up (wakeups.mjs, also with the screen off) and
gives the Sleep Focus the same window (focus.mjs), so notifications quiet down overnight. Upcoming alarm: 30 minutes
before the next alarm a quiet notification says when it rings, with Skip (it skips that one ring; a plain timer, no
wake-up just for it; it goes away when that ring is skipped, changed or past). Timer presets are the owner's own (eight
at most, `presets` in the alarm settings): "+ Save" keeps the time on the wheels, a touch and hold on one removes it.

## Calendar app (apps/calendar, shell/calendar.mjs, shell/alarmd.py)

Built 2026-11-07 (ui lane) on the app kit. Month (a grid with up to three dots a day, the
chosen day's events under it), Week (a day strip and the week's agenda) and Day (all-day chips, an hour grid where
overlapping events sit side by side, a red now line); a segmented control switches them and remembers the choice.
Swipe sideways or use the arrows for the previous or next month, week or day; Today comes back. An event opens in a
sheet (when, place, calendar, repeat, reminder, notes, Edit, Delete); the editor sheet has title, place, all day,
start and end (the end follows the start by the same length, as iOS), repeat (never, daily, weekdays, weekly,
monthly, yearly), reminder (none to a day before) and calendar. The calendars sheet shows or hides each calendar,
renames, deletes, adds one of your own, or subscribes to an .ics link (Google: "Secret address in iCal format";
iCloud: a public calendar; Outlook: a published ICS link; webcal:// works too). Subscriptions are read only,
fetched when the app asks for calendars more than an hour after the last fetch and every 6 hours; the parser handles
time zones (also Windows names), all-day events, DURATION, RRULE (DAILY, WEEKLY with BYDAY, MONTHLY, YEARLY,
INTERVAL, COUNT, UNTIL) and EXDATE. `POST /api/calendar/import {path}` takes an .ics file into a new calendar.
Reminders wake a suspended phone: the server writes the next ones (3 days, 40 at most) to
`~/.local/share/phone/wakeups.json`, phone-alarmd arms them on its RTC alarm clock without ringing and posts
`/api/calendar/due` (shared with Reminders through `shell/wakeups.mjs`, which routes each wake-up by its name prefix), and the server sends the notification (a tap opens Calendar); a timer in the server covers an
awake phone and each reminder is sent once. Data: `~/.local/share/phone/calendar.json`, `calendar-subs/`. API:
docs/API.md "Calendar". Not yet: two-way sync with an account (CalDAV, Google), which waits for the account sync; events from a subscription cannot be edited here.

## Calculator app (apps/calculator)

Built 2026-11-07 (ui lane). A page with no server side: the usual four-column keypad, AC
and C, +/-, %, and the four operators with precedence (2 + 3 × 4 = 14), results rounded to 12 significant digits
so 0.1 + 0.2 shows 0.3. % follows the common rule: after + or − it takes that percent of the number before (200 +
10% = 220), otherwise it divides by 100. = again repeats the last operation. The chosen operator stays lit until
the next number. A swipe across the display deletes the last digit; a touch and hold on it copies the result.
Division by zero shows Error. Long numbers shrink to fit and switch to exponent form from 10^15.

## Voice Recorder app (apps/recorder, shell/recorder.mjs)

Built 2026-11-07 (ui lane). A big red button records the microphone; the clock and a
level meter run while it does (events ten times a second), and Settings > Privacy names "Voice Recorder". "Reduce
background noise" (on by default, remembered) records from the echo-cancelled, noise-suppressed Voice source
(`phone-voice`, docs/VOICE.md); off records the plain Mic. The server writes a WAV while recording, then makes a
64 kb/s mono AAC file with ffmpeg (about 0.5 MB a minute) and drops the WAV; if ffmpeg fails the WAV stays. It
will not start with under 300 MB free, and stops (saving what it has) under 100 MB or at 3 hours. A
recording opens in the list with play, pause and a position slider; the More menu renames or deletes it. Files:
`~/Music/Recordings/*.m4a` (lengths in `.index.json` there), so Files and Player see them too. Recording goes on with
the screen off, since any capture holds off suspend (docs/POWER.md); not yet checked on the phone. API: docs/API.md
"Voice Recorder". Not yet: trimming, and a lock screen control.

## Reminders app (apps/reminders, shell/reminders.mjs, shell/wakeups.mjs)

Built 2026-11-07 (ui lane). The home screen has the Today, Scheduled, Flagged and All cards
with their counts, your lists (each with a colour and its open count), Add list and Completed. A list opens on its
own screen: tap the circle to tick an item (it stays a moment, then leaves), tap the text to edit it, type at the
bottom to add one (in Today the new one is due today). The details sheet has title, notes, date and time, flag,
priority (none, low, medium, high: shown as ! to !!!) and list, and deletes. An item past its due time shows its
date in red. A due item notifies at its time (a date with no time at 9:00), also on a suspended phone: its wake-up
goes to phone-alarmd through `shell/wakeups.mjs`, as Calendar's reminders do. List options (the ... button):
rename, delete (with its reminders; the last list stays). Data: `~/.local/share/phone/reminders.json`. API:
docs/API.md "Reminders". System search opens an item with `#item=ID` (Calendar takes `#date=YYYY-MM-DD&event=ID&occ=MS`,
Notes `#note=ID`, Phone `#contact=ID`). Not yet: sync with an account (CalDAV, iCloud), repeating reminders, subtasks, location
reminders.

## Screenshots app (apps/screenshots, shell/shots.mjs)

**Retired 2026-10-29 (owner):** the app folder is gone; Photos covers it (Screenshots album, Live Text, Markup). Power + volume
still takes the screenshot (`bin/screenshot`) and its thumbnail now opens Photos' editor on Markup (`POST /api/photos/open
{path, mode:"edit"}` from shell/ui/capture.js). `shell/shots.mjs` stays: the thumbnail image, `taken`, OCR and `clip` routes
are still used by the capture overlay and Photos' Live Text. The rest of this section describes the old app.

Stock app for `~/Pictures/Screenshots`. Grid of thumbnails, a viewer (swipe sideways for the next one),
Share (the system share sheet, docs/SHARE.md), Delete (to the trash). **Text** is Live Text: tesseract 5 (Apache-2.0, English)
reads the screenshot on the phone, about 3 s the first time, then cached. Lines get a light outline; a tap
picks a line, a drag picks words, then Copy, Select all or Translate. Links, mail addresses and phone
numbers become chips (open or copy), and QR codes and barcodes (zbarimg, LGPL-2.1) show as "QR: open".
**Markup**: pen, highlighter, six colours, undo and redo, and crop handles on the four corners and four
edges, always shown (drag them; the pen draws everywhere else); Save writes `<name>-edited.png` next to
the original. **Editor from the thumbnail** (iOS): after power + volume up a thumbnail sits in the bottom
left corner for 5 s (overlay page, `shell/ui/capture.js`); swipe it left to keep the shot, long press to
share it, tap it for this editor: Markup with Done on the left and Share on the right. Done asks Keep or
Save (writes the edits over the screenshot) or Delete (trash), then closes the app and focuses the app
that was in front (`POST /api/shots/done`). Share sends what is on screen (edits go to a copy under
`~/.cache/phone/shots/share` until Done). Screenshots also show in the Camera app's gallery (camera roll).

Back: the app sets `window.phoneBack()` (returns true when it handled Back: leaves Text or Markup, then the
viewer). The home page calls it before closing the app once `app.js` has the hook (see SHELL.md).

## Google Maps (apps/google-maps)

Maps on the phone is Google Maps, a web app: `apps/google-maps/manifest.json` (`"type": "webapp"`,
`https://maps.google.com/`, `"browser": "chromium"`, `"shared": true`, a `scope`) and Google's own icon as a 512 px PNG,
built the same way as Gmail (`apps/gmail`). It opens in its own Chromium window on the Browser's shared profile
(docs/BROWSER.md), so a Google sign-in made in the Browser or Gmail carries over; nothing is signed in on a fresh
phone. Pinch, pan and rotate are Google's own touch handling in Chromium.
- **Links**: Google Maps links opened on the phone (`POST /api/open {url}`) go to this app, not the Browser: the
  manifest's `"scope": "https://www.google.com/maps"` makes `webappForUrl` (shell/webapps.mjs) take every
  `www.google.com/maps/...` and `maps.google.com/maps...` URL, while Google search stays in the Browser. A bare
  `maps.google.com/?q=` link (no `/maps` path) still opens in the Browser. `geo:` and `maps:` links go through
  `phone-open-scheme` to a `www.google.com/maps/search/` URL. Apps that show a place link to
  `https://maps.google.com/maps?q=<address>`: a contact's address in the Phone app and an event's location in
  Calendar (a location that is itself a link, a meeting URL, opens as that link).
- **Location**: the page asks through Chromium's geolocation, which the browser extension routes to the phone's
  location engine (config/chromium-webapp/cs.js). It is a site to Settings > Location (`web:https://www.google.com`),
  asked once like any website; it is not one of the built-in apps that share Setup's answer (docs/GPS.md).
- **Voice and agents**: "open maps" or "open Google Maps" opens it by name (assistant `open` intent, the `open_app`
  tool). For "where am I" and place lookups the agents keep using `get_location` and `lookup_place`
  (`/api/location/*`), which need no app.
- Why not our own app: the MapLibre Maps app (`apps/maps`, `shell/maps.mjs`, `/api/maps/*`) dropped pins during a
  pinch even on its newest code (2026-11-25). Its source stays in the tree for reference, but release
  images leave `apps/maps` out, so a fresh phone has only Google Maps.

## Photos app (apps/photos, shell/photos.mjs)

Touch: mouse pointer events within 500 ms of a touch are dropped at the window (WebKitGTK echoes every touch tap as a mouse press 20 to 40 ms later; the viewer took one tap for a double tap and zoomed). One tap shows or hides the viewer's bars, a double tap zooms. The viewer sets `<meta name="theme-color" content="#000">` so the home status bar above it goes black (shell/ui/app.js `appBar`); any page app can do the same.

The phone's gallery: everything in `~/Pictures` (recursively, so camera photos, `Screenshots/` and anything saved there),
`~/Videos`, and the pictures in `~/Downloads` as an album. Routes in docs/API.md ("Photos app").
- **Library** tab: newest first, grouped by day (Today, Yesterday, weekday, date), square thumbnails, video length
  badge, heart on favorites. Years, Months and Days switch at the top; Days has 3 or 5 columns (the grid button), and
  pinching walks Years, Months, 5 columns, 3 columns. Thumbnails load as they scroll into view and are dropped when far
  away. New photos appear by themselves (a file watcher sends the `photos` event). Day groups use `content-visibility: auto`, so
  thousands of items scroll smoothly. A scrubber appears at the right edge while scrolling (grab it and drag: a bubble names the
  month); On This Day (photos from within 3 days of today in earlier years) sits above the days.
- **Select**: Select, then tap or drag sideways across tiles; a long press starts it; a day header selects the day.
  Bulk Share, Favorite, Add to Album, Remove (user albums), Delete.
- **Viewer**: swipe sideways, pinch and double tap to zoom, pan when zoomed, swipe down to close, swipe up for Info, tap
  to hide the bars. Share (the share sheet), Favorite, Edit, Text, Delete; the three dots add to an album, Hide, copy the picture
  or show Info. Videos play with the native controls and have Trim and Info in place of Edit and Text.
- **Live Text** (`livetext.js`): Text reads any picture on the phone (tesseract, `POST /api/photos/ocr`, cached, a few seconds the
  first time) and lays the words over it: drag to select, tap a line, Copy, Select all, Translate (the Bergamot engine), and chips for
  links, mail addresses, phone numbers and QR codes or barcodes (zbarimg). What has been read is searchable in the Search tab.
- **Hidden**: More > Hide moves a picture out of the Library, Recents, Search and the other albums into Albums > Hidden (More >
  Unhide brings it back). There is no lock on it: the phone's lock screen is the guard.
- **Trim** (video, `extras.js`): two handles on a bar, the preview follows; Save as New Clip or Trim Original (the original is
  kept, Info > Revert to Original). ffmpeg stream copy, so there is no quality loss and the start snaps to the previous keyframe.
- Not built, and why: People (no face model on the phone), Map (no offline tiles; Maps is the Google Maps web app), bursts and Live
  Photos (the camera merges a burst into one HDR+ picture, `shell/camera.mjs`; nothing keeps the frames).
- **Albums** tab: Recents, Favorites, Camera, Videos, Screenshots, Downloads and Recently Deleted, plus your own albums
  (create, rename, delete, add, remove). Favorites, albums and the delete list are in `~/.local/share/phone/photos.json`
  (atomic writes), not in the web view's storage.
- **Delete** moves the file to `~/.local/share/phone/photos-trash` (not the system trash) and the Camera app's delete
  does the same. Recently Deleted restores it to the same place or deletes it for good; items older than 30 days are
  purged (at start and every 6 hours).
- **Info**: date and time, file, size, dimensions, camera, lens, exposure, and, when the JPEG has GPS EXIF (Settings >
  Location > Geotag photos), the place from the offline GeoNames table plus the coordinates. No map tiles.
- **Edit** (`edit.js`): rotate, crop (free, original, 1:1, 4:3, 3:4, 3:2, 2:3, 16:9, 9:16), brightness, contrast,
  saturation, warmth, vignette, nine filters, Auto and Markup (pen, highlighter, six colours, undo and redo, the Screenshots app's
  strokes; they are kept in the turned picture, so rotate and crop keep them in place, and painted over the finished pixels). The -100 to
  100 sliders fill from the centre. Pixels are processed in JavaScript. Save overwrites the picture
  and keeps the original in `~/.local/share/phone/photos-originals` (Info > Revert to Original), or writes
  `<name>-edited.jpg`. EXIF is carried over with the orientation reset. No straighten, no video editing.
- **Search**: file name, month, year, weekday, day, "video", "screenshot", "favorite", album names, and the Live Text of
  pictures already read (Text in the viewer, or the Screenshots app; a search reads nothing).
- **Camera link**: the thumbnail in the Camera app opens its viewer, whose All Photos button calls
  `POST /api/photos/open {name}`; the server remembers the item for 20 s (`GET /api/photos/pending`), sends
  `navigate` for the app and `photos-open`, and the app opens that photo. Back leaves the app; it does not return to the Camera.
- **Post-screenshot editor**: `POST /api/photos/open {path, mode:"edit"}` opens the viewer and the editor on the Markup tab. The
  top bar has Done and Share instead of Cancel and Done; Done asks Save (writes over the screenshot, the original is kept) or Keep, or
  Delete, then `POST /api/photos/done` closes the app and focuses the window that was in front. The screenshot thumbnail
  (`shell/ui/capture.js`) still opens the Screenshots app (`POST /api/shots/open`); to switch it, post
  `/api/photos/open {path: <screenshot path>, mode: "edit"}` instead (not done yet: not tested on the phone).
- **Default for images**: `share/applications/phone-photos.desktop` (link it into `~/.local/share/applications`, like
  `phone-share.desktop`) runs `bin/phone-photos %f`, which opens Photos on the file. `bin/phone-photos --set-default`
  (or Settings > Default apps > Images, where Photos is listed first) makes it the handler. A file outside the three
  roots opens the app only.
- Needs `vipsthumbnail` (or ImageMagick), `ffmpeg` and `ffprobe` for thumbnails and video lengths; `wl-copy` for Copy.
- Back: the app sets `window.phoneBack()` (closes sheets, the editor, Info, the viewer, selection, the album).

## Player app (apps/player, bin/phone-player)

The phone's video and music player, and the default app for video and audio files. A native GTK4 and libadwaita
app in Python on libmpv (mpv 0.41, the FFmpeg core VLC also uses; `python-mpv` for the binding). libVLC 3 was ruled
out because it cannot draw into a GTK4 window on Wayland.
- **Files**: `apps/player/player.py` (window, video and audio screens, gestures, sheets), `library.py` (start screen),
  `mpris.py` (media controls), `manifest.json` (home tile, `exec` + `class org.phone.Player`). Launcher `bin/phone-player`,
  handler `share/applications/phone-player.desktop` (linked into `~/.local/share/applications`). State in
  `~/.local/share/phone/player.json` (resume points, recent, last tab); cover art cache in `~/.cache/phone-player/art`.
- **One instance**: `phone-player FILE|URL...` hands the files to a running Player over D-Bus (`org.gtk.Application.Open`)
  and focuses it; otherwise it starts Player on its own workspace in an app scope. `phone-player --set-default` sets the
  Videos and Music defaults through `/api/defaults` (Settings > Default apps does the same).
- **Video**: mpv's render API draws into a `GtkGLArea` (EGL `eglGetProcAddress`, the area's own framebuffer). Black, full
  screen and immersive (the window goes fullscreen, so the shell hides the status bar and pill; the first edge swipe
  shows them). It turns with the phone when rotation is allowed. Software decode (next point). While a video plays the app
  holds a logind `idle` inhibitor, so the screen does not dim or turn off.
- **Decode**: the GStreamer engine (default since 2026-11-07, `gstengine.py`): H.264, HEVC and VP9 on the iris hardware
  decoder (12 to 22% of a core in the app against 60% for libmpv), other formats in GStreamer's software decoders.
  `"engine": "mpv"` in `~/.local/share/phone/player.json` or `PLAYER_ENGINE=mpv` uses libmpv (software, `hwdec=no`;
  mpv's iris route `v4l2m2m-copy` ran at 520% with a frozen picture, docs/VIDEO.md "Players"); the GStreamer engine
  falls back to it when it cannot start. Aspect overrides and the subtitle position follow the engine.
- **Touch**: tap shows or hides the controls (they hide after 3 s while playing); double tap on the left or right third
  skips 10 s back or forward, in the middle it pauses; a sideways drag seeks with a time preview; up and down on the left
  half is brightness (`/api/brightness`), on the right half volume (`/api/controls/volume`); a pinch switches Fit and Fill.
- **Controls**: top bar Back, title, Subtitles, More; bottom seek bar with elapsed and remaining time, speed, previous,
  play/pause, next (in the folder), aspect. Sheets (`Adw.Dialog`, a bottom sheet on the phone): Subtitles (tracks, Off,
  Load a subtitle file), Audio track, Speed (0.5x to 2x), Aspect and zoom (Fit, Fill, Stretch, 16:9, 4:3, 21:9), Sleep
  timer (15 to 60 minutes or the end of the track). Subtitles in the phone's language or English come on by themselves.
- **Audio**: a cover screen (embedded art via ffmpeg, else `cover.jpg`/`folder.jpg`, else a placeholder), title and
  artist from the tags, a queue of the folder, next track at the end. It keeps playing in the background and with the
  screen off; memd leaves an app with a playing stream running. Back from it goes to the library with a now playing bar.
- **Off screen**: when the window is hidden (home, another app, the lock screen; GDK's `SUSPENDED` state) a video keeps
  its sound but stops decoding pictures, and the idle inhibitor is released; coming back brings both back. A window that is
  off screen without that state (seen once when it opened behind home) is caught by a watchdog: frames that wait over 2 s
  for a draw count as hidden. mpv's PipeWire stream is given `application.process.id` (`PIPEWIRE_PROPS`), which is how
  phone-memd sees the playing stream; without it Player was frozen 15 s after the screen went off.
- **Library** (the tile with no file): bottom tabs Videos (Continue watching with progress, then every video in
  `~/Videos`, `~/Downloads`, `~/Movies`), Music (`~/Music`, `~/Downloads`), Recent. Thumbnails come from Files'
  `/api/files/thumb`. Resume: a video (or audio longer than 10 minutes) stopped more than 10 s in and more than 15 s
  before its end starts there next time.
- **MPRIS**: `org.mpris.MediaPlayer2.phone_player` (Gio, in-process), so the control center media card, the lock screen
  and `playerctl` see it (title, artist, album, length, cover, position, play, pause, next, previous, seek, rate,
  volume). `mpv-mpris` was not used: it would register as `mpv`, not as Player.
- **Defaults**: Player is the default for video and audio MIME types. Photos stays the viewer for its own library: Files
  still sends pictures and videos in Pictures, Videos and Downloads to Photos with "Open in". In Files a tap on an audio
  file or on a video format WebKit cannot play (mkv, avi, wmv, flv, mov, ts, mpg ...) opens Player directly
  (`PLAYER_EXT` in `apps/files/app.js`); mp4, webm and m4v keep the Quick Look preview.
- mpv's own `mpv.desktop` is hidden from the Apps grid by an override with `NoDisplay=true`
  (`share/applications/mpv.desktop`, linked into `~/.local/share/applications`); it stays in Open with. Overrides in
  `~/.local/share/applications` win over `/usr/share/applications` since 2026-10-29 (`desktopIndex` in shell/icons.mjs
  used to let the system copy win).
- Icon: mpv's own (`iconName: mpv`) until a generated one is made.
- Test helpers: `PLAYER_DEBUG=1` logs taps, visibility and frame drops; `PLAYER_LOOP=1` loops the file; `PLAYER_HIDE_S`
  changes the 3 s auto-hide.

## Files app (apps/files, shell/files.mjs)

The phone's file manager, modelled on iOS Files and Google Files. Routes in docs/API.md ("Files app").
- **Home tile**: the tile keeps the key `builtin:files` (so the saved layout and dock keep its place), but `loadApps` in
  `shell/ui/app.js` draws it from `apps/files` and opens it as a page app. `POST /api/open {target:"files"}` (the assistant's
  "open the file manager") navigates to it. Without `apps/files` the old Nautilus launch is the fallback. Nautilus stays installed.
- **Recents**: the newest files anywhere in the home folder, grouped by day. **Browse**: storage card (from `/api/storage`),
  Favorites (pinned folders), On This Phone, Downloads, Documents, Pictures, Videos, Music, removable media in
  `/run/media/<user>`, Trash. **Clean**: large files (50 MB+), old downloads (60 days+), duplicates, Trash, app caches.
- **Folders**: list or grid, sort by name, date, size or kind, hidden files switch, breadcrumbs, search inside the folder, New
  Folder. Select (button, or long press): Share, Copy, Move (a folder picker), Trash, and More (Rename, Duplicate,
  Compress to ZIP, Extract, Open with, Favorite, Info). Trash has Undo in the toast.
- **Delete** goes to the freedesktop Trash with `gio trash` so Nautilus agrees; Photos keeps its own Recently Deleted. The Trash
  screen restores or deletes for good. Only the home Trash is listed (not per-mount trash on removable media).
- **Preview** (Quick Look): images (pinch, double tap, swipe to the next, swipe down to close), video, audio, PDF (pages
  rendered by `pdftoppm`), text, archive contents, and an Open card for anything else. Open in uses Photos for pictures
  and videos in Pictures, Videos or Downloads, else the default app, else Open with.
- **Safety**: paths are checked server side (realpath inside `~` or removable media). `~`, the standard folders, `~/phone`
  and hidden top-level folders are read only. File bytes are sent with `Content-Security-Policy: sandbox` and HTML as text,
  because the page shares an origin with the home screen.
- **Share and defaults**: Share opens the share sheet; the sheet's Save to Files copies to Downloads and then opens Files on
  the saved file. `share/applications/phone-files.desktop` (link it into `~/.local/share/applications`) runs
  `bin/phone-files %f`; `bin/phone-files --set-default` (or Settings > Default apps > Folders, where Files is listed first)
  makes it the handler for `inode/directory`. The owner's `~/.config/mimeapps.list` still says Nautilus until that is run.
- Needs `bsdtar` (ZIP and extract), `gio`, `pdftoppm`/`pdfinfo` (poppler), `vipsthumbnail` or ImageMagick, `ffmpeg`/`ffprobe`.
  No `zip`/`unzip` binaries are needed.
- Back: `window.phoneBack()` closes sheets, the preview, selection, folder search, then folder screens.

## Documents app (apps/documents, shell/files.mjs, bin/phone-documents)

Our PDF reader (2026-11-25), in place of GNOME Papers, which release images leave out (`RELEASE_DROP` in
rootfs/build-rootfs.sh).
- **List**: every PDF in the Files index (`GET /api/files/docs`), newest first, with a page thumbnail, folder, date and
  size; "Recently opened" on top with the page each was left on; a search field filters by name and folder. Long press:
  Open, Share, Show in Files, Remove from Recently opened.
- **Reader**: pages drawn by the server (`/api/files/pdf`, pdftoppm, cached) in boxes shaped like the page, loaded near
  the view and dropped far from it. Pinch to zoom (1x to 4x, re-drawn sharper after the pinch), double tap for 2.5x and
  back, one tap hides the page number. The page pill (and More) go to a page; Search (`/api/files/docsearch`) lists the
  matches with their page; Share and Show in Files in the bar and in More.
- **State**: `localStorage` "documents.recent" (12 recently opened) and "documents.pos" (the page each PDF was left on,
  200 kept).
- **Opening a PDF from elsewhere**: `bin/phone-documents FILE` (share/applications/phone-documents.desktop, the
  application/pdf default on a new image) posts `/api/files/opendoc`; the app gets the `documents-open` event, or
  `/api/files/docpending` when it was not running. `phone-documents --set-default` makes it the PDF default again.
- **Icons**: `make-icons.py` (app icon, mono icon and the in-app glyphs as PNG masks).

## Notes app (apps/notes, shell/notes.mjs)

Notes are plain Markdown files, so the owner, other apps and the phone's agents can read and write them without the app:
`~/Documents/Notes/<title>.md`, folders are real sub-folders (one level), pictures are in `~/Documents/Notes/.attachments/`
and a note refers to one on a line of its own (`![photo](.attachments/<12 hex>.jpg)`). What a file cannot hold (note id,
created time, pinned, the Recently Deleted list) is in `~/.local/share/phone/notes.json` (atomic writes); lose it and every
file still opens. Deleted notes move to `~/.local/share/phone/notes-trash` and are purged after 30 days. Files added or
edited outside the app appear the next time the list loads (the app reloads it when it comes to the front and on the `notes`
event). The title is the first line, and the file is renamed to match when you leave the note, not while you type.

- **List**: search (title, text, tags, folder), Pinned first, then groups by Today, Yesterday, Previous 7 and 30 Days, months;
  sort by Date Edited or Date Created; list or gallery view. Swipe left for Move and Delete, right for Pin (a long swipe does
  the first action); a long press opens the same actions. Delete shows an Undo toast.
- **Folders** screen: All Notes, Unfiled, folders (long press: rename, delete), tags (`#word` anywhere in a note; tap a
  `#tag` in a note to filter), Recently Deleted (restore or delete for good, Delete All, days left).
- **Note**: opens rendered (headings, bold, italic, strikethrough, code, quotes, lists, links, pictures); a checklist circle
  toggles with one tap, a link opens, any other tap starts editing on that line. Editing is a Markdown text field (the system
  touch menus Cut/Copy/Paste work in it) with a toolbar that never takes focus: Undo, Redo, Style (Title, Heading,
  Subheading, Body, strikethrough, monospace, quote, divider), Bold, Italic, bullets, numbers, checklist, indent, Link and
  Photo (a picker over the Photos library; pictures are added as a strip and shown under the text). Enter continues a list,
  Enter on an empty item ends it. Undo and Redo are the app's own history (Ctrl+Z from the keyboard's panel goes there too).
  Word and character count under the title bar. Autosave 0.7 s after typing, on leaving and when the page hides; there is no
  Save button. If a file changed on disk since the page loaded it, the on-disk version is kept as "<title> (earlier version)".
  Share sends the text (and pictures) to the system share sheet. An empty note is not kept.
- **Layout and keyboard**: the editor is a flex column (header, text, toolbar), so when the keyboard shrinks the page the
  toolbar stays on top of the keyboard and the caret is scrolled into view (a hidden mirror measures the caret).
- **First run**: the old page kept one note in localStorage `notes.text`; the app sends it once to `POST /api/notes/migrate`
  and it becomes a note (the localStorage value is left in place).
- **Agents**: the `notes` tool in `shell/mcp/phone-tools.mjs` (list, search, read, create, append; docs/TOOLS.md), or the
  routes in docs/API.md.
- Not done: Files-app attachments (pictures come from Photos), locked notes, drawing, scanning, tables, reminders, colours,
  and a voice command for "take a note" (an agent with the `notes` tool can do it). Attachments are not garbage collected.
- Back: `window.phoneBack()` closes sheets, leaves Edit, goes from a note to the list, from Folders to the list.

## Translation engine (shell/translate.mjs, shell/translate-worker.cjs)

The Translate app (apps/translate) was removed by the owner on 2026-10-29. The engine below stays: it serves the
Translate chip in the Screenshots app's Live Text.

Offline translation. The engine is Bergamot (the Marian translator Firefox uses, MPL-2.0) built to
WebAssembly, run by Node in a worker process that starts on the first request and exits 90 s after
the last one. Models are the Bergamot/Mozilla int8 student models (about 20 MB per direction,
checked against the SHA-256 in their registry). Nothing is installed until the owner taps Get on a
language in the app (Languages); the download goes to `~/.local/share/phone/translate/` (engine 5 MB,
`models/<from><to>/`). English pairs with bg, cs, de, es, et, fr, it, pt, ru, uk; two non-English
languages go through English. "Detect language" guesses from the script and common words. Speed on
the phone: about 0.2 s per sentence once loaded, about 1 s to load. Live Text in Screenshots has a
Translate chip that uses the same route.

