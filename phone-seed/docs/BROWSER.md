# Browser

One browser, **Browser** in the Apps grid: Chromium 158 with the phone's own controls. It shares
one profile with every web app (YouTube, YT Music, X, Instagram and every site added to the home
screen), so a login in the browser is a login in the apps and the other way round. The Browser tile wears Chromium's own
icon (`iconName: "chromium"` in `shell/webapps.mjs`, from the system icon theme); there is no separate Chromium tile: its
`.desktop` file and `apps/chromium` are hidden, the package stays because Browser runs on it.

- **Tabs** are windows of the browser extension (Chromium popups): the page fills the screen at a
  phone's width (at most 480 CSS px, "Phone width" below), no tab strip, no toolbar, no address bar of Chromium's own.
- **The bar** at the top, under the status bar, is ours (`config/chromium-webapp/bar.py`): back, the address (tap
  to type, swipe sideways for the next or previous tab), the tab count (tab grid) and the menu. It moved from the
  bottom on 2026-11-18 (owner: "url bar at top"), like Chrome on Android. Menu > "Address bar at the bottom" puts
  it under the thumb, above the gesture bar (Chrome on Android's own setting; `~/.local/share/phone/browser/bar.json`,
  2026-11-25); the pages move with it (the workspace's gap changes side).
- **Web apps** are Chromium app windows of the same profile, each on its own workspace with its
  own icon, name and status bar colour.

GNOME Web and Chromium's own desktop window stay installed (Firefox and Angelfish were removed 2026-11-21) but are not in the
Apps grid (see "Other browsers").

## Using it

| Do | What happens |
|---|---|
| Tap the address | The editor opens in its place at the top, suggestions under it (best first) and the keyboard below: open tabs, bookmarks and history (on the phone only, nothing is sent while typing), "Search for ..." (the default search engine, Google unless changed in Settings > Search engine). The mic next to the field is the phone's own dictation (docs/VOICE.md): it listens until a pause, then searches or opens what was said. Opened on a page, the first row is that page with Copy (the whole address to the clipboard) and Share; a tap on the row edits the address. The pencil on a suggestion puts it in the field to type on from there. A site whose name starts with what was typed comes right under the first row |
| Swipe left or right on the address | Next or previous tab |
| Tap the tab count | Tab grid ("Tab grid" below): two cards across, each with the site's icon, the title, a close x and a picture of the page as last seen. Tap a card to switch, x or a sideways swipe to close, + (bottom right) for a new tab, Close all |
| Tap the menu (three dots) | Forward, Reload, Bookmark (star), Share (system share sheet), Find in page (every match marked, the current one stronger, "3/12" in the bar, arrows or Enter to step); New tab, Reopen closed tab (when any was closed), Add to Home screen (or Open in app), Desktop site (per site, kept), Site settings & permissions, Address bar at the bottom (switch), New tab page, Pause muted videos (switch), Block ads (switch), Ad blocker settings, Downloads, History, Bookmarks, Passwords, Settings |
| Swipe down on the address (up, with the bar at the bottom) | Tab grid |
| Tap a video that waits | It plays: muted videos that start by themselves (feeds, previews, background loops) wait for a tap ("Autoplay" below) |
| Pick a file for an upload | The Files picker opens over the page: tap a folder to open it, tap a file, then Select ("Uploads" below) |
| Swipe in from the left edge | Back (the shell sends Alt+Left to `chrome-*` windows); in the tab grid or editor it closes them |
| Pull down at the top of a page | Reload (`--pull-to-refresh=1`) |
| Two fingers apart, long press | Pinch zoom; a long press selects a word with handles and a Copy menu |
| A link that opens a new window | A new tab, or the web app for that site |
| A video goes fullscreen | The page takes the whole screen (Hyprland fullscreen); the bar steps aside |

**New tab page** (owner 2026-11-25). A new tab, and the Browser opened with no tab to bring back, shows google.com
itself: Google's own page with its logo and Doodles, drawn by Google; nothing of Google's is bundled. Menu > "New tab
page" (a sheet in `bar.py`) or Settings > Default apps > "New tab page" picks another: the built-in page, DuckDuckGo,
Bing, a blank page, or any address (typed in the Browser's sheet; http or https, a real host, no spaces, checked by
`homeAddress()` in `shell/webapps.mjs`). The choice is `browserHome` in the shell's settings (`GET /api/browser` gives
`home {kind, url, custom, engine, choices}`, `POST /api/browser {home: {kind, url?}}` sets it); the server tells the
running bar (`{home}` on its socket), the bar tells the extension (`{t: "home"}`), and the next new tab uses it. A tab
still on that page as it opened is not kept for the next start. With no connection the built-in page opens instead
(`navigator.onLine`), and a new tab whose page fails (no DNS, refused, no route) or has shown nothing after 8 s turns
into the built-in page with one line saying which site could not be reached, never Chromium's error screen (`bg.js`
"new tab page"; checked on the phone with an address that does not resolve).

The built-in page (`newtab.html`, `newtab.js`) works offline: a plain search pill that names the search engine
("Search Google", the name from Chromium's own default search engine; a tap opens the address editor, the mic opens it
listening), History and Bookmarks, the sites used most as round icons (their favicons from Chromium's store, never
letters; local test pages left out), "Continue with this tab" (the tab in front before this one, with its picture),
tabs from the last run that were not reopened, and recent bookmarks. No logo or wordmark of anyone (until 2026-11-25
it drew "Google" in Google's colours); with Google as the engine two of its services show as plain buttons, AI Mode
(`google.com/search?udm=50`) and the camera that sends a photo to Google Lens. No Incognito button: the extension's tab windows
are not allowed in incognito, and Chromium's own incognito window is the desktop one. Its icons are raster masks
(`ntp-*.png`, made by `ntp-icons.sh` from the Adwaita symbolic set). New tab (menu or tab grid) opens this page without
the keyboard, as Chrome does. Downloads go to
`~/Downloads`; the bar says so and the phone shows a notification when one is done; a tap on that
banner opens the file in its default app. Menu > Downloads is our own page (`downloads.html`, from
`chrome.downloads`; Chromium's chrome://downloads is wider than the screen): tap a row to open the
file, x takes it off the list (the file stays), Clear all empties the list.

## How it is built

| Piece | Where | What it does |
|---|---|---|
| Profile | `~/.local/share/phone/browser/chromium` | Logins, cookies, history, passwords of the browser and every shared web app (excluded from snapshots, an undo does not log you out) |
| Command | `browserCommand()` in `shell/webapps.mjs`, saved in `~/.local/share/phone/browser/command` | `env CHROME_DESKTOP=phone-browser.desktop /usr/lib/chromium/chromium <CHROMIUM_APP_FLAGS> --disable-features=MediaRouter --pull-to-refresh=1 [--force-device-scale-factor=<k>] --user-data-dir=<profile>` (the scale: "Chromium's own dialogs"); every launch carries the same flags, because whichever starts Chromium sets them for all |
| Extension | `config/chromium-webapp/` (`manifest.json`, `bg.js`, `cs.js`, `applinks.js`, `color.js`, `autoplay.js`, `newtab.*`, `restore.*`, `start.html`), fixed id `oagpnekhgaaicffknadfoiebfffcegak`; Chromium loads a copy, `~/.local/share/phone/browser/extension` ("Changing the extension") | Opens tabs as popups, tracks the tab in front, carries out the bar's commands, routes links, turns Chromium's desktop windows into tabs, keeps the tabs for the next start, holds muted autoplay |
| Bar | `config/chromium-webapp/bar.py` (Python, GTK 4, gtk4-layer-shell, Vulkan renderer since 2026-11-25, "Tab grid" below), started through `bar-host` | Native messaging host `phone.browser`: Chromium starts it with the browser and it ends with Chromium. Two layer surfaces: the bar, and the editor/tab grid/menu on demand. Listens on `$XDG_RUNTIME_DIR/phone-browser.sock` for the shell |
| Link host | `config/chromium-webapp/open-host` | Native messaging host `phone.open_url`: asks the shell which web app takes a link (`POST /api/webapps/route`), posts download notifications |
| Hosts' registration | `<profile>/NativeMessagingHosts/phone.browser.json`, `phone.open_url.json` | Written by `ensureBrowserFiles()` when phone-server starts |
| Links from other apps | `~/.local/share/applications/phone-browser.desktop` (hidden), `bin/phone-browser`, `/usr/local/bin/phone-open-url` | The http, https and text/html handler and `$BROWSER`; both post to `/api/open {url}` |
| Hyprland rules | set by `bar.py` at start (`ensure_rules`), the same in `hypr/hyprland.lua` | Tab windows (`chrome-oagpnekhgaaicffknadfoiebfffcegak-Default`) go to the workspace `name:browser` and are focused when Chromium asks (`focus_on_activate`); that workspace has a 60 px top gap for the bar (set again at every bar start, so a new height needs no Hyprland restart) |
| Log | `$XDG_RUNTIME_DIR/phone-browser-bar.log` | The bar's decisions (windows moved, minimized) and any Python error |

Sizes (2026-11-18, owner: "font sizes proper (and match phone setting) and inputs big enough buttons big enough"):
the bar is 60 px (the design system's tab bar) with a 48 px address pill, 17 px address text, 24 px icons and 44 px
touch targets; the editor field is 48 px with 17 px text, suggestion rows 60 px (16 and 13 px text), menu rows 52 px
(16 px), tab cards 14 px titles with 44 px close buttons, the Add to Home screen sheet a 64 px icon and 22 px title.
Text follows Settings > Text size by itself: GTK draws fonts at the GTK text-scaling-factor that appearance.mjs sets
(gtk-xft-dpi 110.4 at 1.15), the same factor as the shell's `--t`, so bar.py adds none. Heights and widths are
multiplied by the shell's `--ui-scale` (theme.css phone:scale), read when the bar starts. Web pages and the extension's
own pages (new tab, downloads) follow Text size too: Chromium on Linux multiplies the Wayland scale by the same
text-scaling-factor (2.0 x 1.15 = 2.3125 device px per CSS px), which is a page zoom for every site.

Keyboard: the bar's editor and find surfaces ask for the keyboard ON_DEMAND, never EXCLUSIVE. Hyprland sends
every touch to an exclusive layer, so with EXCLUSIVE the on-screen keyboard came up but none of its keys got a touch
(2026-10-19).

### Tab grid

Owner, 2026-11-25: "the tabs view must show live preview thumbnails of each tab, like Chrome on iOS and Android".

- Cards: two across (more on a turned screen), each a site icon, the title and a 44 px close x over a picture of the
  page. A tap switches, the x or a sideways swipe closes (the card follows the finger and fades; past 40% of its width
  or with a flick it slides out, else it springs back), the round + at the bottom right opens a new tab. The grid
  opens scrolled to the tab in front. A card with no picture yet shows the site's icon, the new tab page a globe.
- Pictures (`bg.js` `snap`): one `chrome.tabs.captureVisibleTab` when a tab is left (another tab comes to the front,
  a new tab opens) and when the grid opens (the tab in front), never on a timer. The worker cuts the top of the page,
  scales it to 360 px and keeps a base64 JPEG (15 to 30 kB). A tab switch waits at most 160 ms for the capture itself,
  never for the scaling. The pictures of open tabs are also kept in `chrome.storage.local` (`th_<hash of the address>`),
  so tabs restored after a browser stop show their pages before they load again; the kept ones of closed tabs are
  removed at the next restore.
- Protocol: `bar.py` asks `{t: "tabs", have: {window id: picture version}, icons: [hosts]}` and gets
  `{t: "tabs", list: [{id, title, url, host, active, audible, tv, thumb?, icon?}]}` at once, only the pictures and
  icons it does not hold; the fresh picture of the tab in front follows as `{t: "thumb", id, tv, thumb}`. Each picture
  is decoded once into a texture; nothing is captured, decoded or laid out while the grid scrolls. Measured on the
  phone: the cards are on screen 58 to 79 ms after the tap (134 to 208 ms the first time after the surface was let go).
- Memory: the cards, their textures and the full-screen surface are let go 30 s after the grid, menu or editor closed
  (`drop_tabs`: the surface is unrealized, its swapchain freed). GPU buffers of the bar process: 8 MB with only the
  bar, 46 to 51 MB while the full surface exists, 9 MB again 30 s after it closed.
- Renderer: GTK's Vulkan renderer (`bar-host`). `{"bench": "tabs"}` on the socket scrolls the open grid for 2 s and
  slides a card for 1 s and logs the frame intervals (it writes the refresh governor's hint so the panel runs at 120 Hz
  as under a finger). 12 tabs, the bar process on the big cores as the touch boost places it:

  | | cairo (before) | Vulkan (now) | GL |
  |---|---|---|---|
  | Scroll | 44 to 47 fps, median frame 23.6 ms | 81 to 92 fps, median 8.4 to 8.9 ms | 89 to 97 fps, median 8.4 ms |
  | Card slide | 56 to 74 fps | 85 to 107 fps | 90 to 111 fps |
  | PSS, bar only / grid open | 41 / 55 MB | 47 / 56 MB | 66 / 85 MB |

  Without the boost (no finger: the bench alone) Vulkan scrolls at 61 to 78 fps and cairo at 39 to 42. Most Vulkan
  frames come at the panel's 8.33 ms; about a quarter take two refreshes (GTK's own layout and paint take 5 to 8 ms
  of CPU per changed frame here, whatever the cards hold: no pictures or no titles gave the same rate). Not measured:
  a real finger (nothing on this image may inject touches, see "Checked and not checked").
- A PyGObject trap found on the way: `translate_coordinates` returns `(x, y)` or `None` in PyGObject 3.58, not
  `(ok, x, y)`. The old grid unpacked three values in its tap handler, so on this image every tap on a tab card raised
  ValueError and never switched tabs. `point_in()` in `bar.py` takes both forms.

### Why tabs are popups

Measured on the phone (page width reported by the page itself): Chromium's normal window lays pages
out at 500 px even in fullscreen or kiosk mode (its desktop toolbar sets a minimum width that stays
when the toolbar is hidden), wider than the 360 px screen. App windows and popups opened by an
extension have no toolbar and get 360 px. So every tab is its own popup window, all on the
"browser" workspace; the one in front is the tab you see (monocle layout).

### Starting and opening

- Not running: `openPhoneBrowser()` starts Chromium with `--app=file://.../start.html#<url>`. The
  extension turns that window into the first tab and closes it. Cold start to first tab: 2.7 to
  3.7 s, the bar 0.3 s later (2026-10-17, just after boot). Measured 2026-11-25 on the 8.1 image (Chromium 158,
  the Browser stopped from the switcher, then the tile): the start window at 0.66 to 0.68 s, the tab's window at 0.89
  to 1.04 s, the bar 35 to 75 ms after it, the page's title at 1.26 s (google.com). The start window now closes only
  once the tab's window has the focus (`whenShown` in `bg.js`): it used to close about 100 ms before Hyprland mapped
  the tab, and the home screen showed for those frames (workspace 2, then 1, then the browser's).
- Running: the shell writes `{"open": url}` or `{"front": true}` to the bar's socket; the extension
  opens the tab at once (no second Chromium process).
- Before either, `thawBrowser()` asks phone-memd to thaw the browser. A frozen Chromium cannot
  answer, and Chromium's process singleton then kills it as hung (seen 2026-10-17: the browser and
  its tabs were gone).
- `POST /api/open {url}` first checks the web apps (`webappForUrl`): a YouTube link opens in
  YouTube, and so on; any other link becomes a tab.
- Chromium's own desktop window (Ctrl+N, a page's `window.open()` without size) is turned into
  tabs at once; links that would open one (target=_blank) are caught by `cs.js` before Chromium
  makes it. Popups a page opens with a size (sign-in windows) are left alone: they need their
  opener.

### Hidden windows, memory and power

- phone-memd freezes the whole browser (every tab and web app: one process tree) 15 s after none of
  its windows is on screen (3 s with the screen off), unless a page plays sound (docs/MEMORY.md).
- While one of its windows is on screen, the others cannot be frozen on their own. `bar.py`
  watches Hyprland and, once a tab or web app window has been off screen for 10 s, asks the
  extension to minimize it (not when it plays sound or is in front). Chromium then treats the page
  as hidden, like a background tab: no drawing, timers throttled. A focus from Hyprland (switcher,
  tab grid) brings it back. Hyprland already stops drawing windows that are not in front.
- Low memory: before phone-memd kills the browser it asks it through the bar (`{"discard": true}` on
  `phone-browser.sock`, then `{t: "discard"}` to `bg.js`) to discard every tab and web app window that is
  not focused and not playing sound (`chrome.tabs.discard`). The renderer ends; the window, address, title
  and history stay, and Chromium loads the page again when the window is shown. memd kills the whole
  browser only if memory is still low within 2 min (docs/MEMORY.md "Heavy apps").
  Debug: `{"states": true}` on the socket logs each window with `discarded` to
  `$XDG_RUNTIME_DIR/phone-browser-bar.log`.
- The bar process: 47 MB PSS with only the bar up, 52 to 57 MB after the grid was used (Vulkan renderer, 2026-11-25;
  41 and 55 MB with cairo, 66 and 85 MB with GL), no CPU while idle (0 ticks over 10 s), no timers when nothing
  changes; it reads Hyprland's event socket. Its GPU buffers: "Tab grid" above.
- `OptimizationGuideOnDeviceModel` is off (`BROWSER_FLAGS` in `shell/webapps.mjs`, 2026-11-25): about 11 minutes after
  every start Chromium launched its on-device model service to rate the hardware, which fails here ("Error loading
  backend" in the journal) and left a 22 MB utility process. Checked: none 12 minutes after a start with the
  flag, and no such journal line.

### Picture in picture

A web video floats in a small rounded window over home and other apps, in web apps and
browser tabs alike. Chromium draws it (its own video PiP: a toplevel titled "Picture in picture"); the phone decides
when it opens, where it sits and how it goes back.

- In: leave a web app or tab with the gesture bar (flick home, a quick switch, a corner swipe) while a video plays
  with sound and fills at least 40% of the width (Android's auto-enter; muted previews, paused videos and mini players
  stay put). On YouTube a PiP button (44 px, top left of the player) shows for 3 s after a tap on the player. In a
  browser tab, the menu's "Picture in picture" floats the page's biggest video, playing or not.
- The window (`hypr/hyprland.lua` rules `pip-*`): floating, pinned to every workspace, 16:9 at half the width, rounded
  16 px, no focus when it opens; first in the lower right corner above the nav bar.
- The grip (`shell/phone-shell.py` `PipGrip`, a transparent layer over the window, mapped only while one floats):
  drag moves it (the window on the finger: Hyprland's windowsMove animation is off for the drag), let go and
  Hyprland's animation carries it to the corner it is heading for (80 ms of the finger's speed ahead); a throw off the
  left or right edge or a tap on the X (top left) closes it; a tap elsewhere puts the video back into its page, still
  playing, and brings its app to the front. Coming back to that app any other way (the switcher, a quick switch) puts
  it back too. Hidden while the phone is locked. Chromium's own controls in the window get no touches.
- How the gesture gets there: Chromium floats a video only from a user gesture in its page, and a touch on the pill is
  not one. At the pill's touch-down in a Chromium window the shell sends one F24 key press (through its virtual
  keyboard) and `{"pip": {"arm": true}}`; at a lift that leaves, `{"pip": {"on": true}}`. Both go on
  `phone-browser.sock` to `bar.py`, then to `bg.js` (`pipCmd`), which runs `pip.js`'s `enter()` in every frame of the
  armed tab, in the page's own world. The menu row goes to the shell (`{"pipKey": ...}` on its colour socket) for the
  key press, then the same way with `manual`. A tap on the window sends `{"pip": {"on": false}}`: `exit()` in every
  tab. The X and a throw send `{"pip": {"close": true}}`: `close()` leaves PiP and pauses the video in its page. A
  Chromium window is never closed through the compositor: that paused the video but left the page stuck "Playing in
  picture-in-picture" with no window (seen on the phone). If the page does not answer within 1.5 s, the grip
  comes back. Only another app's PiP window is closed by the compositor.
- Chromium's PiP window has no app id (class `""`), so the shell takes the class of the other window of the same
  process (`pip_owner_class`) to know it is a browser's.
- No automatic pause or seek: pausing a hardware H.264 decode mid-stream wedged the display engine until a
  reboot (KNOWN-ISSUES.md), so going back is `exitPictureInPicture()`, and the video keeps playing. Only the
  owner's close (X, throw) pauses it, like the site's own pause button.
- Cost: nothing while no video floats (no polling: the grip maps on Hyprland's window events, `pip.js` only defines
  functions until asked). While one floats, `bar.py` minimizes no window, dark screen included: a YouTube window
  minimized behind the lock while its video floated never drew again after the PiP closed. Measured on the
  phone: phone-shell 2 ticks and bar.py 0 to 1 tick in 20 s, with and without a floating video.
- Limits: a video in a cross-origin frame (an embedded player) does not get the key press (it goes to the focused top
  page), so it floats only from the page's own button; the F24 key as Chromium's user gesture is from WebKit's case and works on the phone (home and the quick switch float a YouTube video; 20 enter and restore rounds
  with a hardware-decoded video left the kernel log clean). Leaving the CNN web app's live stream floated nothing
  (not traced: a muted autoplay, which auto-enter skips by design, or a player in a frame).
- Floats again after its page drops it: YouTube's autoplay loading the next video closes Chromium's PiP while
  the sound goes on, so a lock that spanned a track change used to show no video at the unlock. A PiP that goes with
  no tap, X, throw or return by the owner in the 2 s before (`pip_lost_by_page`) is marked lost (`PipGrip.set_lost`,
  also behind the lock: `sync` still looks). With the phone unlocked, nothing floating and its app not in front
  (`pip_may_reenter`), the shell tries at 0.4, 1.5, 3.5, 7 and 12 s after the loss or after the unlock: F24 to the
  source window itself (Hyprland `send_shortcut` with `window = "address:..."`, the focus stays where it is; that
  counts as Chromium's user gesture), then `{"pip": {"on": true, "audible": true}}`, which floats the video of the
  tab that plays sound. `pip.js` picks only a video that plays with sound, so a paused or ended one floats nothing.
  Coming back to the app or 15 s with no float ends it. While a video is lost the shell writes
  `$XDG_RUNTIME_DIR/phone-pip-lost` and `bar.py` minimizes no window, as while one floats. Checked on the phone
  2026-12-05 (the page made to leave PiP behind the shell's back): unlocked, it floated again within 1 s; dropped
  behind a screen-off lock, it floated at the unlock within 1 s with its grip; the owner's tap and X did not float it
  again. A real autoplay change was not reproduced that day: m.youtube.com did not move to the next video while
  hidden.
- Tests: `shell/test/pip.test.mjs` (which video floats, never a pause), `shell/test/pip_test.py` (corners, the throw,
  the X, coming back, floating again after the page drops it).

### Tabs after a restart

The open tabs come back when the browser was closed (swiped away, Close all apps) or stopped by
phone-memd, as on a phone. `bg.js` keeps the web tabs (address, title, which one was in front) in
the extension's `chrome.storage.local` after each navigation, title change, switch and close from
the bar, never when a window goes away (a stop closes every window and the list must survive it).
The first time the browser is shown in a run (cold start, the Browser tile, a link), the 12 most
recent come back as placeholders (`restore.html`: minimized windows that hold the address and title, no page
load), always with the one that was in front, which is shown; a placeholder loads its page when it comes to the
front or on a tap. All tabs are kept (up to 200); the ones past those 12 are listed on the New tab page under
"Tabs from last time" (`olderTabs` in storage, a row leaves the list when opened, Clear empties it), so none is
dropped without a word. The placeholders open after the tab in front is on screen, and `bar.py` hands the
focus back to that tab as each one maps (`{t: "hold"}`): Hyprland gives every new window the focus, minimized or
not, and until 2026-11-25 the last placeholder ended up in front, a dark page with a title under a bar that named
the owner's tab. A tab left on the new tab page is not kept. A link that starts the browser opens on top of them. Close all in the tab grid
clears the list. A web app starting the browser does not bring the tabs back.

### Links to other apps

A page's link that is not a web page (`mailto:`, `tel:`, `geo:`, Android's `intent:`, ...) goes to the phone's own apps,
never to a chooser (before, Google Maps on our phone user agent sent `intent:` links, Chromium asked
"Open xdg-open?" in a dialog wider than the screen, and with no handler GTK's "Open With: no apps available" window
came up and stayed after the browser closed).

| Link | Goes to |
|---|---|
| `intent:` with `S.browser_fallback_url` | that page, in the same tab (`cs.js`, as Chrome on Android does with the app missing); from a script, `phone-open-scheme` opens it |
| `intent:` for an https page, `geo:`, `maps:`, `comgooglemaps:` | the page, or Google Maps search, through `/api/open` (so the Google Maps web app takes it) |
| `intent:` for the Google Maps app | nothing: Google Maps sends one from its own page at every load (its fallback is Google Maps again), and opening it made a tab that sent another |
| `mailto:` | Gmail's compose page (`mail.google.com/mail/?extsrc=mailto&url=...`) |
| `tel:`, `sms:`, `callto:` | the Phone app's keypad with the number filled in (`#dial=`, `apps/phone/app.js`); it never dials by itself |
| `market:`, `itms-apps:` (App Store), anything else (`zoommtg:`, an `intent:` with no fallback) | one quiet notification "Can't open this link"; a scheme not in the policy below first gets Chromium's "Open xdg-open?" dialog (it fits, and has no "always allow" checkbox) |

A tap on an app store link never gets that far: "App store links" below.

| Piece | Where (`port/rootfs/overlay`) |
|---|---|
| Handler | `/usr/local/bin/phone-open-scheme`, `/usr/local/share/applications/phone-open-scheme.desktop` (hidden) |
| Defaults | `/etc/xdg/mimeapps.list` (`x-scheme-handler/*`); the owner's `~/.config/mimeapps.list` still comes first |
| No prompt | `/etc/chromium/policies/managed/phone.json`: `AutoLaunchProtocolsFromOrigins` (those schemes, every origin: the handler only opens pages and fills the keypad) and `ExternalProtocolDialogShowAlwaysOpenCheckbox: false` |
| No chooser | `/etc/xdg-desktop-portal/hyprland-portals.conf`: `org.freedesktop.impl.portal.AppChooser=none`; the portal then has no OpenURI interface, so GLib's fallback to it fails quietly (only Flatpak apps need OpenURI, and there are none) |

Pages fire these links by themselves, and the policy launches them with no question, so `phone-open-scheme` opens
the same page at most once a minute and any page at most once in 3 seconds (`$XDG_RUNTIME_DIR/phone-open-scheme.json`).
Without that, Google Maps' "Continue" (a `market:` link it retries) and its app link opened 40 tabs in a minute.

Check: `xdg-mime query default x-scheme-handler/geo` says `phone-open-scheme.desktop`; `phone-open-scheme 'geo:0,0?q=Paris'`
opens Google Maps. A stuck chooser from before the fix (the Lua config's dispatcher; `closewindow` is not one):
`hyprctl dispatch 'hl.dsp.window.close({ window = "class:^(xdg-desktop-portal-gtk)$" })'`. Any GTK portal window that
does come up floats, centred and capped at 94% of the screen (`portal-dialogs` in `hypr/hyprland.lua`).

### App store links

The Browser says it is Chrome on Android ("Mobile pages" under "Web apps": that is what gets every site's phone
layout; the survey under "Measurements" shows no Linux identity does), so pages offer it Android apps. None of their
links may strand the owner (owner 2026-11-26). `applinks.js` (pure functions, `shell/test/applinks.test.mjs`) says what
a link is; `cs.js` (capture phase, before the page's own click handlers) and `bg.js` act on it. General rules only,
nothing per site.

| A tap on | What happens |
|---|---|
| `intent:` with `S.browser_fallback_url`, or an `intent:` for an https page | that page, in the same tab |
| an attribution hop (`*.onelink.me`, `*.app.link`, `*.page.link`, `*.adj.st`, ...) with a web address in it (`af_web_dp`, `deep_link_value`, `$fallback_url`, `link`, `adj_redirect`, ...) | that page; if it is the page already open, a toast "This is the web version already" (Reddit's "Open App") |
| `market:`, an `intent:` with a package and no web version | the "This app is for Android" sheet |
| `itms-apps:` | a toast "That link is for an iPhone app" |
| a Play Store app page (`play.google.com/store/apps/details?id=`) | loads, and the sheet shows over it |
| a hop with no web address in it | loads; if it redirects to the Play Store or the App Store, `bg.js` takes the tab back to the page it came from (toast "That link wanted the Android app: you stayed on the web"); a second such bounce in 10 s, or a tab with no page before, stays on the store page |

The sheet (a closed shadow root at the page's end, 48 px buttons, light or dark with the theme): "This app is for
Android", Install it in Android apps (Waydroid)? with **Stay on the web** / **Install** (**Open** when Waydroid already
has the app). Install goes through `open-host` (`{"android": {pkg, install}}`): `phone-waydroid start`, then
`waydroid app intent android.intent.action.VIEW market://details?id=<pkg>`, which opens the app's page in Waydroid's
store (F-Droid on this phone: no Google account, docs/ANDROID-APPS.md; an app F-Droid does not carry shows its "not
found"). Without Waydroid, or with no store in it, the sheet says so and offers only Stay. Links a page fires from
script (not a tap) still go to `phone-open-scheme` ("Links to other apps").

### Chromium's own dialogs

Chromium on Linux is the desktop browser, and some of what it draws itself was made for a desktop window (owner 2026-12-05: "Passkeys & security keys" with its QR code ran off the screen). What was found on the phone
(Chromium 158.0.8127.107, Display size 2.7, Text size 115%, a 400 x 893 screen):

- **The modal dialogs are 448 dip wide and do not shrink.** A page's `alert`, `confirm` and `prompt`, "Sign in" (HTTP
  auth), "Leave app?", Passkeys & security keys, print preview, the screen share picker, the USB, HID and serial
  choosers and "Open xdg-open?" are drawn inside the tab's window, 448 dip wide whatever the window's width. Chromium's
  scale was the output scale times GTK's text factor (2.7 x 1.15 = 3.1 device px per dip), which left the window
  348 dip: the dialogs ran off the right edge and their buttons (OK, Cancel, Save) could not be reached.
- **No window rule reaches them.** `hyprctl clients` shows no window for any of them: they are surfaces of the tab.
  The only Chromium surfaces that are windows of their own are the file pickers (Nautilus, through the portal:
  "Uploads" below) and Picture in picture, and both already had rules.
- **Bubbles fit.** Permission prompts (microphone, camera, MIDI, clipboard, fonts, idle, window management, several
  downloads), "Save password?" and Translate are about 320 dip and were never cut off. Location and notifications ask
  on the phone's own sheets.

The fix is a scale and one touch switch, no patch (`shell/chromium-scale.mjs`, `scaleFlags()` in `shell/webapps.mjs`):

| What | How | Why |
|---|---|---|
| `--force-device-scale-factor=k`, k = the screen's logical width / 456 (0.877 at Display size 2.7, 0.986 at 2.4) | Added to the browser's and every web app's command at launch, from Hyprland's monitor and GTK's text-scaling-factor. Not added when the window already has 456 dip (Display size Small with Text size 100%) | On Wayland the switch replaces the text factor and multiplies the output scale (measured: `devicePixelRatio` = 2.7 x k), so Chromium's own UI gets 456 dip and the 448 dip dialogs fit |
| The profile's default page zoom = text factor / k (131% at 2.7 x 1.15) | `partition.default_zoom_level.x` in `<profile>/Default/Preferences`, the value Settings > Appearance > Page zoom writes; set before a start, never while that profile's Chromium runs; `<profile>/.phone-zoom` marks it as ours | Pages must not change: they lay out at the same width and the same device px per CSS px as before (measured: `innerWidth` 346 before, 348 after; `devicePixelRatio` 3.12 before, 3.10 after) |
| `--top-chrome-touch-ui=enabled` | `CHROMIUM_APP_FLAGS` | Touch-sized buttons in those dialogs and bubbles |
| `bg.js` `fitNarrow` | Compares with the tab's `defaultZoomFactor`, not with 100% | Its phone-width zoom (480 px pages at small Display sizes) and "Desktop site" keep working on top of a default zoom |
| `BrowserAddPersonEnabled`, `BrowserGuestModeEnabled`: false | `/etc/chromium/policies/managed/phone.json` | The profile picker (`chrome://profile-picker`) offered a second profile and a guest window; the phone has one profile for the browser and its web apps |
| `requestPointerLock()` rejects on a touch-only phone | `ua.js` (main world, every frame); Chromium's own runs when a mouse is connected (`any-pointer: fine`) | It crashed the whole browser (SIGSEGV in the browser process after a tap on a page that asks for pointer lock, every tab and web app gone; four times on 2026-12-05, also in a plain profile with no extension and none of the flags above) |

What it costs: Chromium's own UI (dialogs, bubbles, its context menus) is drawn at 456 dip across, so smaller than
the phone's Text size asks for (about three quarters of the page's text size at 2.7 x 1.15). A Text size change
reaches web pages at the browser's next start, where it used to be live (the zoom is read at start); a Display size
change should still apply at once (the forced factor multiplies the output scale; not tried on the phone yet). The flags apply from the browser's next start (`memd.py ctl stop <its scope>` or a reboot).

Each surface, checked on the phone on 2026-12-05 with `tools/browser/native-ui-snap` (a screenshot and the window
list) on a test page that calls each API. "Before" is the browser as shipped in 8.2, "after" is with the changes above.

| Surface | What it is | Before | After | Fix |
|---|---|---|---|---|
| Passkeys & security keys (QR, security key) | dialog in the tab | off screen: QR cut, Cancel unreachable | fits, checked | scale |
| Page `alert` / `confirm` / `prompt` | dialog in the tab | off screen: OK unreachable | fits, checked | scale |
| HTTP auth "Sign in" | dialog in the tab | off screen (same dialog class, not captured before) | fits, checked | scale |
| "Leave app?" (beforeunload) | dialog in the tab | same class, not captured before | fits, checked | scale |
| Print preview | dialog in the tab | off screen: Save cut | fits, checked | scale |
| Screen share picker (`getDisplayMedia`) | dialog in the tab | same class, not captured before | fits, checked | scale |
| USB, HID, serial choosers | dialog in the tab | same class, not captured before | fit, checked | scale |
| "Open xdg-open?" (a scheme not in the policy) | dialog in the tab | fits ("Links to other apps") | fits, checked | none needed |
| Microphone, camera, MIDI, clipboard, fonts, idle, window management, several downloads | bubble | fit (microphone checked) | fit, checked, larger buttons | touch UI |
| "Save password?" | bubble | not captured before | fits, checked | touch UI |
| Translate | bubble | not captured before | fits, checked | none needed |
| Location, notifications | the phone's own sheet | fits | fits, checked | none needed |
| Share (`navigator.share`) | the phone's share sheet (`ua.js`) | fits | fits, checked | none needed |
| Payment handler (`PaymentRequest`) | sheet in the tab | not captured before | fits, checked | none needed |
| File pickers (`<input type=file>`, open, save and folder pickers) | Nautilus window through the portal, floating 376 x 550 to 625 | fits | fits, checked | none needed (`file-chooser-size`, `floating-fit`) |
| Date, time and colour pickers, `<select>` list | page popup | fit | fit, checked; `<select>` rows are about 26 px high (desktop list), not touch-sized | none found |
| Downloads | the phone's notification (`open-host`), no Chromium bubble | fits | fits, checked | none needed (`PromptForDownloadLocation: false`) |
| Certificate error page | page | fits | fits, checked | none needed |
| PDF viewer | page, desktop toolbar | fits, small toolbar buttons | same, checked | none found |
| `chrome://settings`, security keys page | page | fits | fits, checked | none needed |
| `chrome://extensions`, `chrome://password-manager` | page with a desktop minimum width | wider than the screen, scrolls sideways | same, checked | none found |
| Profile picker (`chrome://profile-picker`, typed by hand) | page in a tab | wider than the screen, with Add and Guest mode | same width; Add and Guest mode gone, checked | policy |
| Pointer lock | browser crash | crashes the browser | rejected, no crash, checked | `ua.js` |
| Fullscreen | the tab | works | works, checked | none needed |
| "Restore pages?" | bubble | off (`--hide-crash-restore-bubble`) | off | none needed |
| Web Bluetooth | not in this build (`navigator.bluetooth` undefined) | none | none | none needed |
| Site settings bubble, extension install prompt, DevTools | need Chromium's toolbar, the Web Store or a keyboard shortcut | not reachable from the phone's bar; not checked | not checked | none |
| Web app (`--app`) windows | the same process and flags as tabs | same dialogs, same faults | alert and passkey checked in an `--app` window (test profile); the Gmail web app lays out as a phone page | scale |

Hyprland rules were looked at and left as they are: the dialogs that were broken are not windows, and the ones that
are windows (file pickers, the GTK portal's questions, Picture in picture) already fit.

### Uploads (file picker)

`<input type=file>` (and every app that asks the FileChooser portal: Firefox, Flatpak apps) opens
Nautilus's own picker, which fits the screen: Home, Downloads and the other folders, a tap opens a
folder, a tap on a file selects it, Select returns it; the image filter shows for image inputs.
It floats over the page on the browser's workspace, about 0.5 s after the tap.

| Piece | Where |
|---|---|
| Portal routing | `/etc/xdg-desktop-portal/hyprland-portals.conf`: `org.freedesktop.impl.portal.FileChooser=phone-files;gtk` (the rest stays hyprland, gtk) |
| Backend | `/usr/share/xdg-desktop-portal/portals/phone-files.portal`: Nautilus 51 (`org.gnome.Nautilus`, `/org/freedesktop/portal/desktop`) |
| Start | `/usr/local/share/dbus-1/services/org.gnome.Nautilus.service` runs `/usr/local/bin/phone-nautilus-service` (replaces Arch's file of the same name) |
| One tap | `/usr/share/glib-2.0/schemas/90_phone-touch.gschema.override`: Nautilus `click-policy` 'single' by default |

Sources are in `port/rootfs/overlay`. The old picker (xdg-desktop-portal-gtk, GTK 3) was 554 px wide
with its Open button off screen. Why the launcher: xdg-desktop-portal starts its backends while it
starts, and Nautilus at start waits for the portal's bus name, so both waited 25 s (no portal for
any app); and when that start fails the portal offers no file picker at all. While
`xdg-desktop-portal.service` is still starting, the launcher holds the name with a small stand-in
until the portal is up; any later start is the real Nautilus, with `GDK_DEBUG=no-portals`,
`ADW_DISABLE_PORTAL=1` and no `GDK_BACKEND` (which made it refuse the app's parent window). Portal
start: 0.5 s. Nautilus runs only while picking: 111 MB while open, gone about 15 s after the
picker closes; it leaves gvfsd-trash, -recent and -network (49 MB, no CPU). When the owner has Nautilus
open as an app, the picker request goes to that running instance, so phone-memd never freezes Nautilus
(docs/MEMORY.md); a frozen one held the request until it was shown again (2026-10-21). The GTK portal
(the fallback picker, print and app chooser dialogs) waits for a live compositor before it starts
(`/etc/systemd/user/xdg-desktop-portal-gtk.service.d/10-wayland.conf`, docs/SOFTWARE.md).

### Video

Hardware decode: `--enable-features=AcceleratedVideoDecoder` is in `CHROMIUM_APP_FLAGS` (`shell/webapps.mjs`) and
`config/chromium-flags.conf`; Chromium then decodes H.264 and VP9 with `V4L2VideoDecoder` on the iris decoder node, for the
browser and every web app (YouTube, YT Music, X). The SoC has no AV1 decoder, and `config/chromium-webapp/codecs.js` hides AV1 from
pages so YouTube serves VP9. The GPU process is sandboxed now and gets the decoder node from a small opener process ("Sandbox"
below). Check: DevTools Media domain or chrome://media-internals shows the decoder name. Details and numbers: docs/VIDEO.md
"Browser". Applies at the next browser start.

### Camera

The CAMSS `/dev/video*` nodes are raw sensor feeds that only libcamera can drive, so Chromium's own V4L2 capture finds
no camera (getUserMedia `NotFoundError`, checked 2026-10-28 with the old flags). Since 2026-10-28 the flags carry
`WebRtcPipeWireCamera` (`CHROMIUM_APP_FLAGS` in `shell/webapps.mjs` and `config/chromium-flags.conf`; applies at the
browser's next start): Chromium asks the xdg camera portal (`org.freedesktop.portal.Camera`) and takes the libcamera
cameras that WirePlumber offers through PipeWire. WirePlumber now lists all four (`ovaltine-cameras.service` restarts
it after the sensor drivers bind), and the portal's `IsCameraPresent` is true.

Not working end to end yet (2026-10-28):
- Explained 2026-11-04 (media lane): `gst-launch-1.0 pipewiresrc target-object=<node> ! fakesink` failed with
  "target not found" because the test stream had no `media.type`. WirePlumber only links a stream to devices of the
  same media type. With `stream-properties="props,media.type=Video"` every camera links and streams, by id, serial,
  name or as the default. libwebrtc's capturer (Chromium getUserMedia) sets no media.type property, but PipeWire
  derives the stream's media class from the video formats a client offers, so it should link (pwcam5 checks this
  with a video-caps client).
- The portal asks before a host app (Chromium is not sandboxed) gets the camera, with xdg-desktop-portal-gtk's
  dialog, and remembers the answer per app id in the permission store (`devices` table, `camera`). Chromium fails
  to register an app id with `org.freedesktop.host.portal.Registry`, so its id is the empty string. A test run on
  2026-10-28 15:31 that was killed with the dialog open stored `"" = no`, so the portal now refuses Chromium
  silently. Reset or change it only with the owner's OK (`busctl --user call org.freedesktop.impl.portal.PermissionStore
  /org/freedesktop/impl/portal/PermissionStore org.freedesktop.impl.portal.PermissionStore Lookup ss devices camera`
  shows it; `DeletePermission sss devices camera ""` brings the dialog back, `SetPermission sbssas devices true camera
  "" 1 yes` allows every unregistered host app).
- Test: `port/tools/browser/camera-check.sh` (headless Chromium with a throwaway profile, prints one JSON line;
  under the lock with the owner idle; it can show the portal dialog). Plain libcamera capture is unaffected:
  `cam -c 1 --capture=5` works with WirePlumber holding the cameras.

### Autoplay

Muted videos that start by themselves (X and Instagram feeds, YouTube's home previews, background
loops on web pages) wait for a tap. H.264 and VP9 decode on the iris codec ("Video" below), the rest
(AV1 is hidden, other codecs) in software, about a core for a feed. `autoplay.js` runs in the page itself, in every frame, from the start of the page:

- a muted video's `play()` is refused with `NotAllowedError`, the answer Chromium's own autoplay
  policy gives, which sites already handle (they show their play button);
- it plays when the person asked: `play()` right after a tap on that video, or on a player the tap
  opened (a video made after the tap); a tap on a held video without its own button starts it;
- a video the person started keeps playing (it may pause and resume on its own); videos with sound
  are left to Chromium's policy (they need a tap anyway).

Menu > Pause muted videos (on by default) turns it off: `bg.js` then unregisters the script
(`chrome.scripting`), so pages run without it, and reloads the page in front. The setting is
`pauseAutoplay` in the extension's `chrome.storage.local`.

### Processes (site isolation)

Chromium runs the way Chrome on Android does, not desktop Chromium: `--disable-site-isolation-trials` with
`SiteIsolationForPasswordSites` and `SiteIsolationForOAuthSites` (`SITE_ISOLATION` and `CHROMIUM_APP_FLAGS` in
`shell/webapps.mjs`). A site you sign in to (a password typed or saved, or an OAuth sign-in) and a page that asks for it
(Cross-Origin-Opener-Policy) get a renderer of their own; every other frame shares its page's renderer. Desktop
Chromium gives every cross-site frame its own process, and on a page full of ads that was 44 to 84 renderers for one tab
(seen in the owner's browser on 2026-10-27: one Drudge Report tab, 83 renderers two minutes after a cold start). The cost
is the protection desktop isolation adds against a Spectre-style read from a cross-site frame on a site you are not
signed in to, the same trade Android makes. Check: `chrome://process-internals` lists the isolated origins.

### Ad blocking

uBlock Origin Lite (Manifest V3, declarative rules: EasyList, EasyPrivacy, uBlock filters, Peter Lowe's list, malware
lists) blocks ads and trackers in every tab and web app. Chromium installs it from the Chrome Web Store because the
system policy asks for it, and keeps it and its lists up to date like any store extension:
`/etc/chromium/policies/managed/phone.json` (from `port/rootfs/overlay`), `ExtensionSettings` with
`installation_mode: normal_installed` (cannot be removed, can be switched off), plus its own managed settings under
`3rdparty` (no first-run page, no badge). The same file sets `CommandLineFlagSecurityWarningsEnabled: false`: without it
Chromium puts an "unsupported feature flag" bar over the first window because of `--disable-site-isolation-trials`. The policy applies to every Chromium profile on the phone, the browser's shared
one and the older per-app ones.

- Menu > Block ads switches it off or on for everything (`chrome.management.setEnabled` from `bg.js`, which needs the
  `management` permission), then reloads the page in front. The switch hides while it is not installed yet (the first
  start after the policy needs the network).
- Menu > Ad blocker settings opens its dashboard as a tab: filtering mode, and the sites it should leave alone (the fix
  for a site it breaks).
- Its ID is `ddkjiahejlhfcafbddmgiahcphecmpfh` (`UBOL_ID` in `bar.py` and `bg.js`).
- Check: `chrome://extensions-internals` lists it with `location` EXTERNAL_PREF_DOWNLOAD; `chrome://policy` shows the policy.

### Changing the extension

A profile keeps the extension's service worker it registered first: Chromium registers it again
only when the manifest version changes, and registering the same script URL keeps the old script
(seen 2026-10-17: new `bg.js` files, even with a new version, were never run in an existing
profile). So `shell/webapps.mjs` (`buildExtension`) loads a copy of `config/chromium-webapp` from
`~/.local/share/phone/browser/extension`, rebuilt whenever a file changes (checked when the server
starts and before every browser start): the worker is `bg-<hash>.js` and the version
`2.0.<number from the hash>`, and `bg.js` takes over at once (`skipWaiting`). Edit the files in
`config/chromium-webapp`, never the copy; the change applies at the next browser start (close it
from the switcher). The native hosts (`bar.py`, `open-host`) and `start.html` run from
`config/chromium-webapp`.

## Web apps

A web app is `apps/<id>/manifest.json` with `"type": "webapp"` (docs/APPS.md). With
`"shared": true` (all stock ones and every new one) it opens in the browser's profile:

```sh
env CHROME_DESKTOP=phone-browser.desktop /usr/lib/chromium/chromium <same flags> --user-data-dir=~/.local/share/phone/browser/chromium --app=<url>
```

- Window class (Wayland app id): `chrome-<host>_<path with / as _>-Default`, e.g.
  `chrome-music.youtube.com__-Default`. A hidden `~/.local/share/applications/phone-webapp-<id>.desktop`
  carries its name and icon (switcher, notifications settings); the status bar takes the page's
  colour ("Status bar colour" below).
- Its own workspace: a window the running browser opens lands where you are, so `bar.py` moves a
  new web app window that shares a workspace with other windows to an empty one.
- Links: same as the browser. A link to the app's own site in a new window opens another window of
  the app; any other site opens as a browser tab.
- Light and dark: pages see `prefers-color-scheme` from the theme. Chromium reads the xdg portal's colour scheme, which
  `appearance.mjs` sets with every theme change (gsettings `color-scheme`), so Paper and the other light themes get light
  pages. `--force-dark-mode` is gone; it kept everything dark. Its removal takes effect at the next Chromium start.
- Phone width and mobile layouts (2026-11-18): x.com showed its tablet layout (side rail, no bottom tab bar) in tabs
  and in the X app with the Android user agent, Android client hints, `pointer: coarse` and touch all correct (probe
  below). The cause was `screen.width`: Chromium reports the Wayland output's logical width there, 540 at Display
  size 2.0, and x.com picks its layout from it (500 is its line); page zoom does not change it on desktop Chromium.
  With `screen.width` 468 (the page's own width) x.com shows its phone layout; with the page zoomed to 412 but
  `screen.width` still 540 it did not. `ua.js` now reports, in portrait and in the top frame, `screen.width`,
  `availWidth` and `outerWidth` as the page's width and the heights scaled to match, as Chrome on Android does. And
  `bg.js` (`fitNarrow`) zooms any page wider than 480 CSS px down to 480 (Display size 2.0 with Text size 1.0 gives 540),
  per origin, so the next page of that site starts at that width; only origins it zoomed are ever set back
  (`phoneZoomed` in the extension's storage), never a zoom the owner set; landscape is left alone. Checked on the
  phone at 468 px: x.com (tab and app), reddit.com, facebook.com (m.facebook.com), github.com and amazon.com all in
  their phone layouts.
- Desktop site is per site and kept (`desktopSites` in the extension's storage; the site is the host without www.
  or m.): every tab and web app window of that site gets the desktop headers (two session rules, requests to the site
  and everything its pages load) and is laid out at 980 px and zoomed to fit (pinch to read), as Chrome on Android and
  Safari show it. The switch in the menu turns it off for that site again.
- Mobile pages: the user agent string (`CHROME_UA` in webapps.mjs) is an Android phone's, naming the installed
  Chromium's major version (read from pacman's local database at server start; `bg.js` builds the "Desktop site"
  string from the build's own client hints), but Chromium on Linux still
  sent client hints saying desktop Linux (`Sec-CH-UA-Mobile: ?0`, `Sec-CH-UA-Platform: "Linux"`, and the same in
  `navigator.userAgentData`), and X (owner 2026-11-14) served its desktop layout from them. The extension now makes both
  say an Android phone: a session rule in `bg.js` (`mobileHints()`, id 1000000001, priority 1) sets the `Sec-CH-UA-*`
  request headers on every request, and `ua.js` (MAIN world, every frame, document_start) answers `userAgentData`
  (`mobile` true, `platform` "Android", `getHighEntropyValues` with model and version) and `navigator.platform`.
  Desktop site's per-tab rule (priority 2) sets them back to desktop Linux. Takes effect when Chromium next starts.
  Why Android and not an honest Linux phone identity: "Which identity" under "Measurements" (no Linux identity keeps
  the phone layouts; app links are handled instead, "App store links").
- Login: shared with the browser. Service workers, offline pages, IndexedDB and web push
  subscriptions are the site's own, as in any Chromium profile.
- Notifications: the site asks for permission as usual and they reach the phone's notification
  server over D-Bus. In the shared profile every notification carries the desktop entry `phone-browser`
  and the app name "Chromium", with the site on the first body line; phone-notifyd (`webapp_for_site`
  in `shell/notifyd.py`) maps that host to the installed web app, so the card, its icon and the
  per-app settings say "X" or "YouTube" (desktop entry `phone-webapp-<id>`, the site line dropped).
  A site that is no web app shows as "Browser".
  Checked 2026-11-25 (`port/tools/browser/notiftest.sh` and `notiftest2.sh`: a local page in an app window on a throwaway profile, the permission set ahead in
  that profile since nothing can tap Chromium's Allow): `new Notification()` and a service worker's
  `showNotification()` with two actions both reach the notification center (title, text, the site, the actions "Yes"
  and "No"); the action through `POST /api/notifications/action` reaches the worker's `notificationclick` with its
  action and the worker's `client.focus()` brings the app window to the front from Home; a tap
  (`/api/notifications/open`) fires the page's `onclick`. In that window `display-mode: standalone` matches,
  `PushManager`, `navigator.share` and `navigator.setAppBadge` exist (the badge call resolves and shows nowhere: the
  Home screen has no badges). Not there yet: the permission question on the phone's own sheet (it is Chromium's
  Block / Allow prompt), badges on Home icons, a page per web app in Settings, and push while the browser is frozen
  or closed: Chromium's push connection lives in the browser process, phone-memd freezes that process 15 s after its
  last window leaves the screen (3 s with the screen off), and a stopped browser receives nothing. A web app on the
  `no_freeze` list (docs/MEMORY.md; Google Voice is) keeps the whole browser running in the background at the cost
  docs/CALLS.md gives.
- Add to Home screen (browser menu): reads the page's web manifest in the page's own (signed in) context
  (short_name or name, start_url, scope, theme_color, background_color, display, icons) and the page's icon links
  (apple-touch-icon, rel=icon), and sends those icons to `/api/webapps/inspect`, which measures them with the ones it
  finds itself and picks the best square raster (about 144 to 512 px). A site with no icon, or only a favicon under
  96 px, gets a generated one: its first letter in Geist on its theme colour (else a colour from the host), 512 px,
  made with ImageMagick; the sheet says so. The manifest gets `"shared": true`, `"scope"` and `"background"` (the
  splash colour: the launch motion and the status bar start in it until the page reports its own colour). A site
  without a manifest is added as the current page. The menu says "Open in <app>" instead when an app already takes
  the page.
- Links that leave a web app: a tap on a link to another site (another registrable domain than the app's first
  page) opens it in the browser, or in the web app for that site, and the app stays on its page, as installed apps
  do on Android and iOS (`cs.js`, asked by the page's link click; `bg.js` `appSiteOf`). Sign-in pages stay in the app
  (accounts.google.com, appleid.apple.com, Microsoft login, `login.`/`auth.`/`sso.` hosts, `/oauth`, `/login`,
  `/signin` paths). Checked 2026-11-18: example.com's "Learn more" in an Example Domain app opened iana.org as a tab.
- Remove (long press in the grid): removes the folder and the hidden .desktop file. The site's
  data and login stay in the browser's profile, like removing a home screen web app on a phone.
- Older manifests without `"shared"` keep a profile of their own in
  `~/.local/share/phone/webapps/<id>/chromium` and work as before (their own process, own login).

### Notification permission

A site in the Browser or a web app that asks for notification permission gets the phone's own sheet, "Allow <name>
to send notifications?" with Allow and Don't allow (the web app's name and icon when the site is one, else the host),
not Chromium's Block / Allow bar (owner 2026-11-25).

- `notify.js` (the page's own world, top frame) wraps `Notification.requestPermission()` and, while the permission
  is still open, `PushManager.subscribe()`. The question goes through `cs.js` and the worker (`bg.js` `notifyAsk`,
  which takes the origin from Chromium, never from the page) to `POST /api/web-notify/ask`.
- `shell/webnotify.mjs` keeps one answer per site (its origin) in `~/.local/share/phone/web-notify.json`. The first
  ask shows the sheet (`shell/ui/web-notify-ask.js` on the overlay page, built like the app access sheet); later
  asks are answered from the file. No answer in 45 s leaves the permission open and the site may ask again.
- The worker then sets Chromium's own notification setting for that origin to the answer
  (`chrome.contentSettings.notifications`), and only then lets Chromium's `requestPermission()` run: it answers at
  once, with no prompt of its own, and the page's `Notification.permission`, its service worker and push all agree.
- Settings > Privacy > Website notifications lists every site that asked, with its answer; a tap opens the site's own
  page (`ui/settings-privacy.js`, data from `ui/web-notify-model.js`): "Allow notifications" (allow or
  not), "Ask again" (forgets the answer), and for a web app that is allowed and has sent something, how its
  notifications arrive: Pop on screen, Vibrate, Show on lock screen (notifyd's switches for `phone-webapp-<id>` and
  any same-named entry, as on Settings > Notifications > <app>; sound stays there). The web app a site belongs to is
  kept with the answer (`app` in web-notify.json; older answers are matched through `webappForUrl`). Only the sheet
  and Settings can answer or change it, never a script with the token.
  A change reaches the running Browser at once (`{notify}` on the bar's socket, `{t: "notify"}` to the worker, which
  clears and sets its rules again); `bar.py` also reads the whole list at each start.
- Per-app on and off for what an allowed site then sends stays in the notification settings (phone-notifyd); the
  site's page shows the same switches.
- Tests: `node --test shell/test/webnotify.test.mjs shell/test/web-notify-model.test.mjs`; on the phone
  `port/tools/browser/pushtest.mjs`.

### Push while the browser is frozen

Chromium receives web push over one connection of its own (FCM, mtalk.google.com port 5228), held by the shared
browser's process tree. phone-memd freezes that tree 15 s after its last window leaves the screen, so a push used to
sit unread in the socket until the Browser was opened again. `shell/pushwake.mjs` (in phone-server) is the part that
stays awake instead: while a site may send notifications and the browser runs frozen, it reads `/proc/net/tcp` and
`tcp6` every 3 s (two file reads, no process) and looks at the browser's connections to the push ports. Unread bytes
there, or a connection the server closed, and it has phone-memd thaw the browser (as every hand-off to a frozen
browser does); Chromium reads the push, the site's service worker shows its notification, memd freezes the tree again
15 s later. With no push connection at all (after a suspend, which drops Wi-Fi) the browser gets one thaw after 10
minutes, then 30 and 90 minutes apart while none appears.

- Opt-in by nature: no timer exists until the owner has allowed some site to send notifications.
- Not covered: a Browser that is not running (swiped away in the switcher, or not opened since boot), and the phone
  asleep: it suspends 5 s after the screen goes off on battery and Wi-Fi goes down with it (docs/CALLS.md "Screen off
  on battery"), so those pushes arrive when the phone is next awake and the browser next runs. Push with the screen
  off needs the kernel's Wi-Fi wake or the phone on its charger.

### Badges

A web app's `navigator.setAppBadge(n)` puts a count on its Home icon and `clearAppBadge()` (or 0) takes it away;
Chromium on Linux accepts the call and shows nothing, so `notify.js` also reports it (`bg.js` -> `POST /api/badges`
with the page's address, which picks the web app). An app that never set a badge shows the number of its
notifications still in the notification center. `shell/badges.mjs` holds the counts (`badges.json`),
`shell/ui/badges.js` draws them on the Home tiles (`GET /api/badges`, event `badges`).

### Status bar colour

The status bar over a web app or a browser tab takes the page's colour, as Android Chrome and iOS Safari do:
X black with light text, Wikipedia light grey (`#eaecf0`) with dark text. Text is light or dark by relative
luminance (`StatusBar.apply_colors` in phone-shell.py).

- The colour (`config/chromium-webapp/color.js`, top frame of every page): the first `<meta name="theme-color">`
  whose `media` matches now (so `media="(prefers-color-scheme: dark)"` variants work), else the background of the
  element at the top middle of the page (`elementFromPoint` at y=1, then its ancestors, the first with alpha
  at least 0.5), then body and html, then the canvas colour.
- When: page load, back/forward cache, same-document navigations (`navigatesuccess`, `popstate`), theme-color
  meta changes (MutationObserver on head), class or style changes on html and body (a site's own dark mode
  switch; after the first colour at most one check per 500 ms, since some sites write a style variable on html on every
  scroll frame), and colour scheme changes (`matchMedia` change events). Each check waits for the next animation
  frame, so a hidden page checks nothing until it shows. No timers, no polling. A check costs about 0.2 ms
  (Wikipedia, X, measured 2026-10-19). A message goes out only when the colour changes.
  While the page still loads (until its first colour or DOMContentLoaded) each frame it draws is checked too, at
  most once per frame (a MutationObserver on the document queues the check): only a colour the page really paints
  at the top or its theme-color counts then, the body, html and canvas fallbacks wait for DOMContentLoaded. The
  shell's app launch waits for the first report to hand over to the page, and m.youtube.com from cold reached
  DOMContentLoaded 1.25 to 2 s after its window mapped; the early report comes 110 to 290 ms after.
- Path: `color.js` -> `bg.js` (`pageColor`) -> `bar.py` (`page_color`: finds the Hyprland window by class kind
  and title, else the focused one, else for a web app the one window whose class names the page's host (a loading
  page whose title Hyprland does not have yet); a report that came before its window waits for `openwindow` or
  `windowtitlev2`) -> one datagram `{addr, cls, color}` to `$XDG_RUNTIME_DIR/phone-shell-color.sock` ->
  phone-shell.py colours the bar for that window only (`watch_webcolors`, `status_for_class`). Switching
  windows or tabs shows each one's own colour at once.
- Next launch: phone-shell.py keeps each web app's last colour in `~/.local/share/phone/webcolors.json`
  (class -> colour, written 5 s after a change); `/api/apps` gives it as `liveColor`, the launch ghost
  (`launchFx` in app.js) is drawn in it and the status bar starts in it, so a dark app opens dark.
- Fallbacks: the manifest's `themeColor`, then the theme's bar colour. Pages the extension does not run in
  (new tab, chrome:// pages) keep the theme.
- Debug: `grep color $XDG_RUNTIME_DIR/phone-browser-bar.log` (each change, with the window it went to).
- Takes effect at the browser's next start (extension), see "Changing the extension".

### Moving logins from the old per-app profiles

`config/chromium-webapp/migrate-logins` (browser closed): copies the cookies of
`~/.local/share/phone/webapps/<id>/chromium` into the shared profile (existing cookies win, the old
profiles are opened read only and kept). Both sides use `--password-store=basic`, so the values
stay readable. Prints counts only.

## Other browsers

Installed and working, hidden from the Apps grid (`BROWSER_DESKTOP_IDS` and `BROWSER_BINS` in
`shell/webapps.mjs`): Chromium's desktop window. Firefox, Angelfish and GNOME Web (Epiphany) were removed from
the phone and the image on 2026-11-21; they are in Bazaar/Flathub. Switch the default:

```sh
curl -s -X POST localhost:7777/api/browser -d '{"id":"phone"}'   # or chromium
curl -s localhost:7777/api/browser       # {id, name, class, installed, available, webappBrowser}
```

The POST also sets the `x-scheme-handler/http`, `x-scheme-handler/https` and `text/html` handlers
(one `xdg-mime` call). The Browser tile opens the default one.

## Measurements

All on the phone, 2026-10-17, throwaway profiles, logged out, public pages; PSS of the whole
process tree; CPU in % of one core.

### Engine

| | Browser (Chromium 153, ours) | Angelfish 26.08 (QtWebEngine 6.11) | Firefox 157 + mobile-config-firefox |
|---|---|---|---|
| Speedometer 3.1, 3 iterations | **10.2** (plus or minus 6.4) | 6.42 (4.2) | 6.54 (1.3) |
| YouTube watch page | plays (Big Buck Bunny, 139% CPU, software decoding on 2026-10-17; iris decode since 2026-10-18, docs/VIDEO.md) | "Sign in to confirm you're not a bot", no playback (2026-10-16) | not tested |
| Instagram, X, Google sign-in form, chase.com | all load in their phone layouts | not retested | not retested |
| Window on screen | Browser tile 1.5 s (2.7 to 3.7 s just after boot); a link into the running browser 0.64 s | 1.3 s | 3.0 s |
| One Wikipedia page | 561 MB (the bar's 59 MB included) | 479 to 512 MB | 856 MB |
| Web apps with the browser's login | yes (one profile) | no (angelfish-webapp keeps its own) | no web app mode on Linux |

### Old design against this one

The same three pages, each measured while in front (phone-memd reclaims an app 15 s after it
leaves the screen, which would make the old numbers look smaller):

| | Angelfish + one Chromium per web app (until 2026-10-17) | One Chromium (now) |
|---|---|---|
| Wikipedia in the browser | 512 MB | 561 MB |
| + YT Music web app | 622 MB | +209 MB |
| + X web app | 435 MB | +89 MB |
| Total | **1569 MB** | **859 MB** |

### CPU

| | |
|---|---|
| Static page in a tab, in front | 0.2% |
| Test feed (4 muted 640x360 H.264 loops, `/var/tmp/bq/pages/feed.html`) in front, autoplay pause off | 132% (Hyprland 8%) |
| Same page, Pause muted videos on (default) | 6% (Hyprland 0%); one video tapped: 60% |
| Wikipedia's mobile page in front (tab or app window alike: the page itself, its app banner) | 59 to 73% |
| Same tab in front, YT Music and X off screen (minimized) | 62.6% (tab alone 58.9%) |
| Nothing of the browser on screen, before phone-memd's freeze | 6.6 to 7.6% |
| After 15 s off screen (3 s with the screen off) | 0 (frozen) |
| The bar, idle | 0 |

Before minimizing (2026-10-16 measurement), a page on a hidden workspace kept its timers running
at full rate: about 1.6 to 2.5% for a static page.

### Site isolation and ad blocking (2026-10-27)

`port/tools/browser/pagecost.mjs` on the phone: a headless Chromium as the phone user on a throwaway profile (the ad blocker from a
seed profile Chromium installed it into by policy; headless Chromium ignores `--load-extension`), the phone's user agent at
360 px, then 30 s after the navigation the renderer count, PSS of the whole tree, CPU time and bytes received. Headless draws
in software, so CPU is high for every config alike; compare columns, not absolute numbers.

| 30 s after load | Before (desktop isolation) | Android isolation | Android isolation + uBlock Origin Lite (now) |
|---|---|---|---|
| drudgereport.com | 44 renderers, 1068 MB, 58.5 s CPU, 3.7 MB, no load event in 30 s | 2, 712 MB, 66.1 s, 5.1 MB, load 9.1 s | 3, 303 MB, 5.6 s, 1.0 MB, load 1.5 s |
| weather.com | 53, 1461 MB, 84.5 s, 4.2 MB, no load event | 2, 870 MB, 71.3 s, 7.6 MB, no load event | 3, 401 MB, 17.6 s, 1.5 MB, load 2.1 s |
| cnn.com | 6, 655 MB, 77.3 s, 8.0 MB | 2, 603 MB, 75.4 s, 7.8 MB | 3, 609 MB, 71 s, 6.2 MB |
| en.m.wikipedia.org, m.youtube.com, reddit.com | 11, 971 MB, 31.4 s | 7, 968 MB, 31.8 s | 9, 1097 MB, 32.8 s |
| All six | 114 renderers, 4155 MB, 252 s CPU, 18.3 MB | 13, 3153 MB, 245 s, 23.0 MB | 18, 2410 MB, 127 s, 11.2 MB |

Isolation alone saves memory but not CPU, and a page then loads more ads (network up); the ad blocker takes the CPU and the
network down. On light pages the ad blocker costs 30 to 90 MB (its own worker). In the owner's browser after the change: one
Drudge tab and two restored ones, 6 renderers and 779 MB for the whole tree, against 83 renderers before.

### GNOME Web against the Browser (2026-10-27)

Both on screen like an app launch (`port/tools/browser/onscreen.sh`: own workspace, throwaway profiles, each warmed up
once so its ad blocker is in place; GNOME Web 51.1 on WebKitGTK 2.54.1 with its default ad blocker, Chromium with the
Browser's flags and uBlock Origin Lite). PSS of the whole process tree and CPU time 30 s after opening the page.

| | Browser (Chromium) | GNOME Web |
|---|---|---|
| Speedometer 3.1, 3 iterations | **9.98** (plus or minus 6.5) | 7.40 (plus or minus 2.4) |
| drudgereport.com | 396 MB, 4.8 s | 338 MB, 6.6 s |
| cnn.com | 876 MB, 44.8 s | 802 MB, 28.6 s |
| en.m.wikipedia.org | 426 MB, 19.8 s | 394 MB, 11.8 s |
| m.youtube.com | 488 MB, 8.5 s | 890 MB, 16.2 s |
| weather.com | 498 MB, 12.7 s | 1911 MB, 51.8 s |
| Five pages | **2684 MB, 90.6 s** | 4335 MB, 114.9 s |

GNOME Web is about 10% lighter on simple pages and 26% slower on Speedometer, and heavy pages (weather.com, YouTube) cost
it two to four times the memory. It also put the keyboard up over every page it opened (its address bar takes the
focus). reddit.com is left out: Chromium's fresh profile got Reddit's bot check, and the GNOME Web run was cut by a
screen lock. So the Browser stays on Chromium.

### 2026-11-25 (8.1 image, Chromium 158, Display size 2.7)

| | Before | After |
|---|---|---|
| Browser tile, browser stopped: tab window on screen | 0.89 to 0.93 s, with the home screen shown for about 60 ms in between | 0.98 to 1.04 s, no home screen in between |
| Browser tile, browser running (frozen): on screen | 0.10 s, the bar 0.11 s later | same |
| Tab grid: cards on screen after the tap | after a capture and its scaling (100 to 300 ms by the code's own note) | 58 to 79 ms |
| Tab grid scroll, 12 tabs, 120 Hz panel | 44 to 47 fps (cairo) | 81 to 92 fps (Vulkan), median frame 8.4 ms |
| A tap on a tab card | nothing (ValueError, PyGObject 3.58) | switches |
| After a start with saved tabs | the last placeholder in front | the tab that was in front |
| Page scroll, en.m.wikipedia.org/wiki/Linux, synthesized touch flings over DevTools (throwaway profile) | | 110.6 fps while moving, frame median 8.36 ms, p95 11.7, p99 18.9 ms, 7% of frames dropped |
| Bar process | 38 to 41 MB PSS (cairo) | 47 MB, 52 to 57 MB after the grid (Vulkan) |
| On-device model service | a 22 MB process from 11 min after each start | none |

Page scroll (`port/tools/browser/scrollbench.mjs`): a headed Chromium with the saved command on a throwaway profile, `Input.synthesizeScrollGesture` (touch,
2400 px/s, three screens down and two up, four times) with a trace of `DrawFrame` events; the refresh governor's hint
keeps the panel at 120 Hz as a finger does (without it the panel scans at 60 Hz and the same run shows 60 fps).

### Which identity: Android or a Linux phone (2026-11-26)

Owner: "Does the browser user agent correctly identify as a linux phone so sites won't try to get it to download android
or ios apps?" It does not, on purpose. Tested whether an honest Linux phone identity would keep the phone layouts and
lose the app pushes: 28 sites, five identities, each a full identity (UA string, `Sec-CH-UA-*` headers and
`navigator.userAgentData` through DevTools `Emulation.setUserAgentOverride` with `userAgentMetadata`, `navigator.platform`),
at 450 x 1000 CSS px, touch, logged out, headless Chrome 158 on the PC, each identity in its own browser context
(`port/tools/browser/uasurvey.mjs`).

| Id | UA string (Chrome/158) | `Sec-CH-UA-Mobile` / `-Platform` |
|---|---|---|
| A (now) | `Mozilla/5.0 (Linux; Android 14; OnePlus 10T) ... Mobile Safari/537.36` | ?1 / "Android" |
| B | `Mozilla/5.0 (X11; Linux aarch64; Mobile) ... Mobile Safari/537.36` | ?1 / "Linux" |
| C | `Mozilla/5.0 (Linux; Mobile; aarch64) ... Mobile Safari/537.36` | ?1 / "Linux" |
| D | `Mozilla/5.0 (X11; Linux aarch64) ... Mobile Safari/537.36` | ?1 / "Linux" |
| E | desktop Linux (`... Safari/537.36`, no Mobile) | ?0 / "Linux" |

| Site | A Android | B, C, D (Linux, mobile) | E desktop |
|---|---|---|---|
| Google Search | phone layout | desktop page at 980 px, cut off | desktop |
| Google Maps | phone Maps, with an "Open the Google Maps app?" dialog (Keep using web) | desktop Maps squeezed into the screen | desktop |
| LinkedIn, Twitch, eBay | phone layout (m.twitch.tv) | desktop layout | desktop |
| YouTube | m.youtube.com | B, C m.youtube.com; D desktop | desktop |
| Facebook | phone page, "Open app" dialog | B, D login dialog; C "Facebook is not available on this browser" | login dialog |
| TikTok | profile, "Open TikTok" dialog | "Something went wrong" under an "Open TikTok" sheet | desktop, works |
| Reddit | "Open App" button | "Open App" plus a "View in Reddit App" bar (more) | none |
| Instagram | "See full profile in the app" wall | the same | the same |
| Pinterest, Quora, weather.com, Medium, Spotify | app sheet or button | the same | Pinterest, Quora desktop |
| X, Threads | app dialog | no dialog | no dialog |
| NYT | "Read in the app" button | none | none |
| Wikipedia, CNN, ESPN, Chase, Discord, Gmail (signed out), Play Store page | the same in A to D | | Wikipedia desktop skin |
| Amazon, Yelp, Netflix | not measured: they answered the PC's headless runs with error or robot pages for every identity | | |

Result: no Linux identity keeps the phone layouts. Google Search, Google Maps, LinkedIn, Twitch and eBay give a Linux
phone their desktop pages, TikTok and Facebook (C) break, and the worst app pushers (Reddit, Instagram, Pinterest,
Quora, TikTok) push their app to any phone, Linux or not; Reddit pushes harder. A Linux identity only drops the
dialogs of X, Threads, Facebook, Maps and NYT. So the Browser stays Chrome on Android (`MOBILE_UA` in
`shell/webapps.mjs`, `mobileHints()` in `bg.js`, `ua.js`), and the app links those sites send are handled instead
("App store links").

### Checked and not checked

Checked 2026-11-25 on the phone through the bar's test commands and screenshots: the tab grid with real pages
(pictures, icons, titles, active border, tap, x, a swipe past the close point, a short swipe that springs back, the
grid after a browser restart with the kept pictures), find in page on Wikipedia ("3/12", marks, stepping, no match),
the menu, the editor's page row, the address bar at the bottom and back, the new tab page choices (Google, built-in,
an address that does not resolve, an invalid address), cold starts with and without saved tabs. Not checked with a
finger: nothing on the 8.1 image may inject touches (phone-touch needs a root-written lease, agent-use runs need an
owner session), so the swipe on a card, its hand-over with the grid's own scrolling, the on-screen keyboard over the
editor and the find bar, and the bar's swipe gestures at the bottom were not exercised by touch.

Checked on the phone: tab grid, address editor and suggestions above phone-osk, typing, menu, new
tab, swipe between tabs, links from another app (0.64 s) and from a web app (new tab), Add to Home
screen sheet and the resulting app (same process, own workspace, route, remove), element fullscreen
(Hyprland fullscreen, bar hidden, Escape back), back key (Alt+Left), minimize and restore of off
screen windows, the frozen-browser hand-off (thaw), one switcher card for all tabs, login cookies
copied from the old profiles (by name).

Checked 2026-10-17 evening (throwaway profiles, local test pages):
pull to refresh (the page reloads), two-finger pinch zoom (2.5x, injected through uinput), long press
selects a word with handles and a Copy menu (clipboard checked), Chromium's "Save password?" sheet
across the top (Never, No thanks, Save; it stays over later pages until answered), a download
(`~/Downloads` at once, bar toast, banner "Browser / Downloaded"; Menu > Downloads opens
chrome://downloads, a tap opens the file in its default app, Text Editor for text), web
notifications (permission prompt Block / Allow; they arrive as app "Chromium" with desktop entry
`phone-browser` and the site on the first body line), rotation (the bar spans the
landscape width under the page), the Add to Home screen sheet (keyboard down until the name is
tapped, then the sheet sits above phone-osk), uploads, autoplay pause and tabs after a restart (the
sections above).

Fixed 2026-10-19: the downloads page and the banner tap (above). Not right yet: Camera and
microphone prompts: the camera goes through the portal and PipeWire now, but no frames arrive yet ("Camera" above).

## Angelfish (removed)

The patched Angelfish build (two fixes, `packages/angelfish`) and `IgnorePkg = angelfish` were removed 2026-11-21, together with Firefox and mobile-config-firefox. The measurements above are the 2026-10-17 comparison against them.

## Sandbox

Measured 2026-10-18 on a throwaway profile, `grep Seccomp /proc/PID/status` and the namespace links of each process
(`port/tools/sandbox/`). The kernel has user, pid and net namespaces and seccomp
(`/proc/config.gz`), so Chromium's own sandbox works where it is allowed to start.

| Process | Sandbox before | Now |
|---|---|---|
| Renderers, storage service | seccomp-bpf plus own user, pid and net namespaces | same |
| Network service | none (Seccomp 0) | seccomp-bpf (`NetworkServiceSandbox` in the flags; applies at the next browser start; HTTP and HTTPS pages load) |
| GPU process | none (Seccomp 0, "sandboxed false") | seccomp-bpf on every thread, hardware GL and iris video decode (below; applies at the next browser start) |
| Zygotes, browser | none by design (they start the sandboxed ones) | same |

**GPU process.** Chromium starts GL before the sandbox (`gpu/ipc/service/gpu_init.cc`). Mesa's freedreno driver starts worker
threads while it does (ir3 shader compiler, shader cache, u_trace, GL driver thread), the sandbox refuses to start in a process
with several threads, and the GPU process carries on without it ("InitializeSandbox() called with multiple threads in process
gpu-process", `sandbox_linux.cc`; the message is only a warning for the GPU process). No flag fixes it:
`--gpu-sandbox-start-early` starts the sandbox first, but then GL runs inside it, and the sandbox's file broker and seccomp policy
are compile time lists for ChromeOS, Chromecast and AMD, Intel, NVIDIA and VirtIO GPUs (`content/common/gpu_pre_sandbox_hook_linux.cc`,
`sandbox/policy/linux/bpf_gpu_policy_linux.cc`, paths under `/usr/lib64` that this distro does not have). For an Adreno on aarch64
Linux they allow no DRM node, no sysfs device files, no glvnd files, `sched_setscheduler` only for pid 0 and no
`fcntl(F_DUPFD_QUERY)`, so Mesa falls back to llvmpipe or the process is killed (SIGSYS).

`port/tools/sandbox/phone-gpu-preinit.c` (LD_PRELOAD, installed as `/usr/local/lib/phone-gpu-preinit.so` from `rootfs/overlay`) gets
Mesa and the video decoder to run inside the sandbox. It loads the libraries in the zygote, opens the render and card nodes and reads
the sysfs files before seccomp starts, answers those paths from that snapshot, and maps Mesa's thread-priority and descriptor-compare
calls to forms the policy allows. For video it forks a tiny opener process before seccomp (it shows in `ps` as a second
`--type=gpu-process` with one thread and Seccomp 0, and ends with the GPU process): it opens only the iris decoder node found by driver
name in `/sys/class/video4linux` (video17 here) and passes the descriptor back; a request is an index, never a path. Nothing else is
widened. `shell/webapps.mjs` sets `LD_PRELOAD` and `--gpu-sandbox-start-early` for the browser and the web apps, and only when the
shim file exists (the flag without the shim would drop the GPU to software GL). No sandbox is switched off anywhere.

Measured 2026-10-18 with the saved production command on a throwaway profile: GPU process Seccomp 2 on every thread, `sandboxed true`,
"ANGLE (freedreno, FD730)", WebGL page 120 fps (115 to 119 before) with the same CPU, renderers and storage service Seccomp 2 in their own
namespaces, network service Seccomp 2. Video 1080p inside the sandbox: `V4L2VideoDecoder`, `kIsPlatformVideoDecoder true` for VP9 30 fps
(GPU process 24%, renderer 10%) and H.264 60 fps (GPU 46%, renderer 16%). Mesa's shader cache is off inside the sandbox (mkdir is not allowed),
and that costs nothing measurable: kernel #132, 2026-10-18, a shader test page (`port/tools/sandbox/shaders.html`, rig `shadertest.sh`),
time from launch to result and GPU process CPU: sandboxed 1551 ms and 750 ms at the first launch, 1304 and 600 at the second; without
the sandbox and with Mesa's cache 1423 and 800, then 1303 and 570; a warm Mesa cache with a new profile 1505 and 810. Mesa's cache
grew 12 KB for that page. Deployed to the phone (phone commits 713cd62 for the network service, 9450fb7 for the
GPU shim and flag). Checked again on kernel #130 (2026-10-18 18:43, production command, throwaway profile): GPU process Seccomp 2
on all 20 threads.
The Chromium desktop launcher (`config/chromium-flags.conf`) does not get the flag or the shim: it is not used by the Browser.
A proper fix is a patched Chromium allowlist.

Check: `ps -eo pid,args | grep type=gpu-process`, then `grep Seccomp /proc/PID/status` (2 is sandboxed), `SystemInfo.getInfo` over
DevTools (`port/tools/sandbox/sysinfo.mjs`, `gpu.auxAttributes.sandboxed`).

## Troubleshooting

- Crashes: Chromium's own output goes to the journal (`journalctl --user -t chromium`, `CHROMIUM_LOG` in
  `shell/webapps.mjs`, which starts it through `systemd-cat`), the core to `coredumpctl list chromium` and crashpad's
  minidumps to `~/.config/chromium/Crash Reports/pending` (whatever the profile). The package has no debug symbols, so a
  stack shows addresses only; the journal line before the crash is the useful part.

- No bar: `cat $XDG_RUNTIME_DIR/phone-browser-bar.log`; `pgrep -af chromium-webapp/bar.py`. The bar
  shows only while a tab is the window in front.
- A tab opened as a wide desktop window: the extension did not run (check `--load-extension` in
  `~/.local/share/phone/browser/command`) or the bar host is missing from
  `<profile>/NativeMessagingHosts/`.
- Pages under the bar: the workspace rule is missing; `hyprctl -j workspacerules` should list
  `name:browser` with a top gap of 60 (bar.py sets it at start).
- What a page sees: `{"probe": true}` on `$XDG_RUNTIME_DIR/phone-browser.sock` logs, for every web page window, its
  width, zoom, Desktop site state, innerWidth, outerWidth, screen size, devicePixelRatio, userAgentData mobile and
  platform, and the pointer and hover media that match, to `$XDG_RUNTIME_DIR/phone-browser-bar.log` (`probe:` lines).
  Test commands on the same socket: `{"width": N}` (the phone width, 0 = default 480),
  `{"ui": "edit"|"tabs"|"menu"|"find"|"home"|"close"}`, `{"do": "desktop"|"install"|"add"|"mic"|"bottom"|"top"|"newtab"}`
  (menu actions without a touch, for screenshots), `{"type": "text"}` (into the find field, else the address field),
  `{"step": 1|-1}` (the find arrows), `{"card": {"i": N, "do": "tap"|"close"|"swipe"|"nudge"}}` (a tab card, through
  the gesture's own handlers), `{"bench": "tabs"}` (frame intervals of the open grid, in the log),
  `{"home": {"pick": kind, "url": ...}}` (the new tab page, as its sheet picks it). `PHONE_BROWSER_LOG` and
  `PHONE_BROWSER_SOCK` point a test copy of `bar.py` at its own log and socket.
- Start over without losing logins: close the browser (swipe it away), open it again. Never delete
  the profile folder: it holds every login.

Sources:
- Chromium window types and extension popups: https://developer.chrome.com/docs/extensions/reference/api/windows
- Native messaging: https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging
- Page visibility of minimized windows and timer throttling: https://developer.chrome.com/blog/timer-throttling-in-chrome-88
- Hyprland Lua API: `/usr/share/hypr/stubs/hl.meta.lua` on the phone
- Angelfish source: https://invent.kde.org/network/angelfish
