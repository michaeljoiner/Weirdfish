# Mods

A mod is one personal change to the phone, kept apart from the stock OS. It can be a look (css), behaviour on a
screen (a script), a change to the OS's own code (a patch) or a background program (a service). When the owner asks
for something for themselves ("make the status bar clock orange", "a battery tile in control center", "three-finger
swipe opens the camera"), the agent makes a mod instead of editing files in `~/phone`. The owner can switch each mod on or off,
turn them all off at once, delete or share them, and the stock files stay the same as the OS we ship, so OS
updates and later changes never collide with personal tweaks.

We call them mods everywhere the owner sees them: the Mods app, Settings > Appearance > Mods, notifications and what
the agents say ("I made a mod called Orange status bar clock").

Code: `shell/mods.mjs` (storage, API, the combined sheet, safe mode), `shell/ui/mods.js` (loading on each page,
live swap, ready check), `apps/mods/` (the Mods app). Tests: `node --test shell/test/mods.test.mjs`.

## When to make a mod, and when not

Ask one question first: is this for this owner, or for everyone who runs the OS? For this owner it is a mod, unless no
mod can do it. Go down the table and stop at the first row that fits (AGENTS.md rule 9 is the short form; MODS-V2.md
"How an agent chooses" has the reasons).

| Request | Do |
|---|---|
| Theme, accent, wallpaper, icon style, text size, lock clock style or layout, dark mode | The setting (`POST /api/appearance`, docs/THEMES.md): it already exists and Settings shows it |
| A colour, font, size, spacing, shape, shadow or visibility of a part of the phone's own screens, an app or the status bar over apps | A css mod (`mod_save`, `phone-mod make css`, `POST /api/mods`) |
| Show something, react to something, a tap that does something, on a hooked part | A script mod, sandboxed (`mod_save` with `script`, `phone-mod make script`) |
| A new tile, status item, lock or home widget, shade section, search source | A script mod on a slot ("Slots") |
| Something on a page that hooks and slots don't reach | A page-access script mod; say which hook was missing |
| A change to how the OS's own code works: a gesture, a layout, a rule in the server | A patch mod: edit `~/phone`, check it, `phone-mod make patch` ("Making a patch mod") |
| Something that runs with no page open: a schedule, a watcher, a log | A service mod (`phone-mod make service DIR`, "Service mods") |
| A whole new app or game | The owner's own app (docs/APPS.md), not a mod |
| A bug in the OS, or the owner says it belongs in the OS or is for everyone | A stock change, one turn, committed |
| Packages, `/etc`, system units, kernel, firmware | A system change (docs/SYSTEM.md); mods don't reach these |

- Never edit `shell/ui/*.css`, `theme/themes/*` or other stock files for a personal change. A stock edit on the phone
  stops shell updates until it is adopted into a mod.
- A bug fix is a stock change even when a patch mod could carry it. If the phone needs it today and the OS gets it
  later, make the patch mod and say so; the update absorbs it when the OS catches up.
- A patch past about 150 changed lines or 8 files is probably a feature that wants a slot, a service or an app.
- Prefer hooks to selectors, slots to injected elements, a sandboxed script to a page script.
- A mod that runs code is saved off. Switching it on (`mod_toggle`, `phone-mod enable`) puts the OK sheet on the
  phone: tell the owner to look at it, and don't ask again in the same turn if they say no.
- Tell the owner in plain words: the mod's name, what it does, and that the Mods app switches it off. Check the screen
  after making it, as for any UI change.

## Storage

`~/.local/share/phone/mods/<id>/` (never inside `~/phone`):

- `manifest.json` (format 2 since #264, docs/MODS-V2.md "Storage and manifest"): `{format: 2, id, name, description,
  parts: [{kind: "css", targets: ["home"|"overlay"|"lock"]}], enabled, created, updated, createdBy?: {turn, prompt,
  agent}, updatedBy?, osVersion, suspended?: {at, reason, by}, approved?, optionDefs?, options?, history?, kind: "css", targets}`.
  `optionDefs` is the mod's list of options and `options` the owner's values that differ from the defaults (see "Options").
  `kind` and `targets` at the top are copies for an OS rolled back to before v2. A v1 manifest (`kind: "css"`,
  `targets`, no `parts`) is read as one css part and rewritten as format 2 on its next save. A mod with a part of a kind
  this OS does not build yet (a `patch` that changes a file outside `shell/ui`, `apps` and `theme`) is
  listed switched off with `unsupported`, and can't be switched on, changed, copied or exported here.
- `mod.css`: the rules.
- `assets/`: the mod's own pictures, fonts and sounds (png, jpg, webp, gif, svg, woff2, woff, ttf, otf, ogg, mp3,
  wav; one folder deep at most), served without a token at `/mods/<id>/assets/<file>` with a sandboxing CSP. An svg
  with scripts or event handlers is refused.

`state.json` next to them holds the Stock look switch and the last safe-mode stop. A `STOCK` file in that folder
(or `PHONE_MODS=off` in phone-server's environment) starts the server in the stock look until it is removed.
`~/.local/share/phone` is outside the turn snapshots, so undoing a turn does not remove a mod; switch it off or delete it.
A mod made during an agent turn remembers the turn id, the agent and the owner's request (`createdBy`); `osVersion` is
the `~/phone` commit it was made on.

Limits: 256 KB of CSS per mod, 1 MB of CSS for all (the pages parse every enabled mod), 200 mods, 2 MB per asset, 64
assets and 5 MB of assets per mod, 64 MB for the whole folder. Refused: `@import`, `@namespace`, `url()` to anything but
this phone's own paths (`/theme/...`, `/api/wallpaper?...`, the mod's own `/mods/<id>/assets/...` but not another
mod's) or a `data:image/...` picture, `</style>`, `<script>`, HTML
comments, `expression()`, `javascript:`, unbalanced braces, unclosed comments or strings.

## Pages (targets)

| Target | Page | What is on it |
|---|---|---|
| `home` | `shell/ui/index.html` | Home screen, its status bar, dock, page dots, search, Settings, the app frame |
| `overlay` | `shell/ui/overlay.html` | Notification shade, control center, banners, HUD |
| `lock` | `shell/ui/lock.html` | Lock screen (phone-locker) and the always-on view |
| `all` | all three | |
| `status` | the GTK status bar over apps (`phone-shell.py`) | The bar's clock, icons, percent and battery, css translated (below) |
| `apps` | every web app on `theme/app-kit.js` | The app kit's pieces in every app (css only) |
| `app:<id>` | `apps/<id>/index.html` | One web app, by its folder name (`app:notes`); refused when there is no such app (css only) |

Targets are sorted as pages, then `status`, then `apps`, then `app:<id>` by id. Script mods run on the three shell
pages only. Android apps and browser web apps do not load mods.

### The status bar over apps

Over an app the status bar is GTK (`StatusBar` in `shell/phone-shell.py`), not a web page, so the server translates
(`shell/modsstatus.mjs`). It reads the rules a mod with the target `status` writes on `status-bar`, `status-clock`,
`status-icons`, `battery` and `battery-percent` (alone or nested as on the page, `[data-part=status-icons]
[data-part=battery]`) and keeps these properties: `color`, `background-color`, `background` (a plain colour),
`opacity`, `font-family`, `font-size` (6 to 24 px), `font-weight`, `font-style`, `letter-spacing`, `padding` and
`margin` (8 px at most top and bottom; no margin on the whole bar), `border` and its sides (3 px at most),
`border-radius` and `min-height` (40 px at most). Theme variables, the mod's options and `calc()` are resolved to
values (`--u` and `--t` are 1 there); `!important` is dropped, since the sheet loads at user priority above the theme.
Pseudo-classes, classes, child elements, at-rules and any other property are left out; `GET /api/mods` and the Mods
app name them ("Part of this mod does not show on the status bar over apps", `statusNote`). Colour and font on
`status-bar` or `status-icons` reach the text and glyphs inside, and a rule on an inner part wins over one on the bar.

The sheet is `$XDG_RUNTIME_DIR/phone-mods-status.css` (first line `/* v: <version> */`), written when the enabled mods
or the theme change. phone-shell reloads it, colours the cairo glyphs (Wi-Fi, Bluetooth, battery) from it, and reports
a GTK parse error or a bar taller than 40 px to `POST /api/mods/health {page: "status", v, ok: false, problems}`; the
server switches off the mods on `status` (the ones changed in the watch window first), never the stock look.

A new mod with css on status parts and no targets given gets `home` and `status`: an orange clock is orange over apps
too (`mod_save`, `phone-mod make css` and `POST /api/mods` alike). Given targets are kept as given.

### Mods for apps

Every app that loads `theme/app-kit.js` loads `/mods/app/<id>.css` last in its `<head>`: the enabled css mods with the
target `apps` or `app:<id>`, oldest first, in the same comment frame as the page sheets (`ETag` is the mods version).
On its own origin (`<id>.localhost:7778`, `shell/appport.mjs`) the app gets the same sheet, its own only. The shell's
`{type:"mods"}` event reaches the open app through `theme/app-bridge.js` (`{phone:"mods", v}`) or, on the shell's
origin, `window.__pkMods(v)`; the app loads the new sheet beside the old one, no reload.

The kit names its pieces with `data-part` (table below, page `apps`) and keeps naming new ones as they are added. An
app can register its own parts in its manifest, `"parts": {"note-card": "A note in the list"}` (lower-case names with
dashes, 40 at most), and set them itself (`data-part="note-card"`); `GET /api/mods/hooks?page=app:<id>` lists the
kit's parts with the app's.

Ready check: 400 ms after each sheet loads, the kit checks that the body and every `.pk-header` and `.pk-tabbar` still
show (a screen the app keeps hidden, as Notes' Folders, is left alone). A part that is hidden with the sheet and shown with it off is reported to `POST /api/mods/health`
`{page: "app:<id>", v, ok: false, problems}`; the server switches off that app's css mods (the ones changed in the
watch window first, when any are), never the shell pages' or other apps' mods, and never the stock look. Through
appport the report is rebuilt as `{page: "app:<own id>", v, ok, problems}`, so an app can't name another app or a mod.

Script mods run in apps too: a script part with the target `app:<id>` or `apps`. app-kit adds the shell's
runtime, `<script src="/mods.js" data-page="app:<id>">`, which loads `/mods/app/<id>.js?level=sandbox|page` and runs
each mod as it does on the shell pages (below), with the kit's parts as hooks. The kit tells it about screens: a tab
chosen, a screen pushed or popped (`app.screen {app, screen, how: "tab"|"push"|"pop"}`) and Back (`app.back {app,
handled}`); `app.open` and `app.close` follow the app being shown and hidden. The shell's `mods` event reloads the app's
sheet and its scripts. Through appport the app's own origin serves `/mods.js` and `/mods-frame.html` (the frame's
`frame-ancestors` names the app's origin), forwards `/mods/app/<own id>.js` only, forwards `POST /api/mods/bridge` with
the page forced to `app:<own id>`, and forwards a script's fault as `{page: "app:<own id>", mod, error}`. The server
answers a bridge call only for a page the mod targets, and counts a fault only for a mod that runs on that page. A
script can't target the status bar over apps (`status`): it is a GTK bar, css only.

### Options

A mod can list up to 12 options; the Mods app draws a control for each on the mod's page and sets the values live.

- Making one: `options` in the save body (`POST /api/mods`, `mod_save`, `phone-mod make`) is the list:
  `[{id, type, name, default, ...}]`. `id` is a short lowercase name. Types: `colour` (`default` a hex, `rgb()`/`hsl()`,
  a colour name, `currentColor` or `var(--theme-variable)`), `number` (`min`, `max`, optional `step` and `unit`: px, %,
  em, rem, s, ms or deg), `switch` (`true`/`false`), `choice` (`choices`: 2 to 12 lowercase words, as strings or
  `{value, name}`) and `text` (`max` 1 to 60). `options: null` drops the list; a save without `options` keeps it.
- In CSS: `var(--mod-<id>-<option>)`, from a `:root { ... }` block at the top of the mod's part of each sheet it is in.
  A number gets its unit, a switch is `1` or `0`, text is a quoted string. The native status bar gets the same values
  resolved. A script mod with options and no css still puts its block in the sheets of the pages it runs on.
- In a script: `mod.options` is `{option: value}` (the owner's value, or the default when none is set or the list
  changed under it), and `mod.on("options", fn)` fires when the owner changes one.
- Setting them: `POST /api/mods/<id>/options {values: {option: value}}` (merged; `null` puts one back to its default)
  or `{reset: true}` -> `{id, options, values}`. A number is clamped and put on its step; a bad value is refused and
  nothing changes. The sheets are rebuilt and the `mods` event goes out. A value is never code, so this needs no OK.
- `GET /api/mods/<id>` and the list carry `optionDefs` and `optionValues` (the values in effect).
- Sharing: an export keeps the list with its defaults, never the owner's values; an import starts from the defaults.
- The Mods app: colour as a row of swatches (the default first), number as a slider, switch, choice as a segmented row,
  text as a field, and "Reset to defaults" when a value differs.

## How it loads

Each page has `<link id="mods-link" href="/mods/<page>.css">` and `mods.js` at the end of `<head>`. The server serves one
combined sheet per page: the enabled mods for it, oldest first, each between `/* mod: <id> */` and `/* end mod: <id> */`
(`GET /mods/home.css`, no token, like `/theme/`). `mods.js` keeps the link last in `<head>`, so a mod wins over a
stock rule of the same weight, including the `<style>` blocks other scripts add. Every change broadcasts
`{type: "mods", v}`; the page loads the new sheet next to the old one and drops the old one when it has loaded (no
reload, no flash). In stock the sheet is an empty comment.

## Hooks: the supported surface

Select parts by `data-part`, not by ids or classes: ids and classes change with stock work, these stay. The list below
is kept in `shell/mods-hooks.json` (the hook registry), which `GET /api/mods/hooks[?page=home|overlay|lock|apps|app:<id>]` serves
with the slots, script events, reads, actions and permissions planned for script mods (docs/MODS-V2.md). A test
(`shell/test/mods.test.mjs`) fails when a registered part disappears from its page's sources, or a page sets a
`data-part` the registry does not list; a part that goes away moves to the registry's `removed` with a plain note.

| `data-part` | Page | Part |
|---|---|---|
| `status-bar` | home | The home status bar (header) |
| `status-clock` | home | The time in it |
| `status-icons` | home | Its right side (Wi-Fi, cellular, battery) |
| `battery` | home, lock | The battery glyph (`.batt`; its inner `div` is the fill) |
| `battery-percent` | home, lock | The number beside it |
| `home-pages` | home | The pager with the app grid |
| `app-tile` | home | One app button (grid, dock, folders) |
| `home-widget` | home | One widget on the home grid (`.wslot`, docs/WIDGETS.md); the card inside is `.hw` |
| `app-icon` | home | Its icon box |
| `app-label` | home | Its name |
| `dock` | home | The dock (tiles inside are `app-tile` too: `[data-part=dock] [data-part=app-label]`) |
| `page-dots` | home | The page dots |
| `nav-pill` | home, lock | The home indicator zone; the bar is its `::before` |
| `search-bar` | home | The search bar (pull down on Home) |
| `search-field` | home | Its text field |
| `settings` | home | The Settings sheet |
| `notification-shade` | overlay | The shade |
| `notification-card` | overlay | One notification card in the shade |
| `notification-group` | overlay | The header of an app's stack of notifications in the shade |
| `banner` | overlay | A notification banner |
| `banners` | overlay | The banner area |
| `shade-clock` | overlay | The clock at the top of the shade |
| `control-center` | overlay | The control center |
| `cc-grid` | overlay | Its tile grid |
| `cc-tile` | overlay | One tile (`data-id` names it: `wifi`, `bluetooth`, ...) |
| `cc-clock` | overlay | Its clock |
| `lock-clock` | lock, home | The lock screen clock |
| `lock-date` | lock, home | The date above it |
| `lock-status-icons` | lock, home | The lock screen's status icons |
| `aod-clock` | lock, home | The always-on clock |
| `app-header` | apps | An app's top bar (`.pk-header`: title and back or menu buttons) |
| `app-title` | apps | The app's title in it (`.pk-title`, `.pk-nav-title`) |
| `tab-bar` | apps | The tab row at the bottom of an app (`.pk-tabbar`) |
| `tab` | apps | One tab in it (`[aria-selected=true]` is the open one) |
| `sheet` | apps | A sheet that slides up over an app (`.pk-sheet`) |
| `list-row` | apps | One row of a list (`.pk-row`) |
| `button` | apps | An app-kit button (`.pk-btn`) |
| `toast` | apps | The short message that pops up in an app (`.pk-toast`) |

Prefer the theme's variables so a mod follows theme and dark mode changes: `--accent`, `--accent-text`, `--text`,
`--text-dim`, `--bg`, `--surface`, `--surface-2`, `--border`, `--radius-pill`, `--danger`; sizes scale with
`calc(Npx * var(--u))` (layout) and `calc(Npx * var(--t))` (text). Full list in docs/THEMES.md. If a stock rule still
wins (a more specific selector), add `!important` to that one declaration.

## Examples

Status bar clock in the accent colour, bold:

```css
[data-part="status-clock"] { color: var(--accent); font-weight: 700; }
```

A thin, wide clock with a little letter spacing:

```css
[data-part="status-clock"] { font-weight: 300; letter-spacing: 0.04em; font-variant-numeric: tabular-nums; }
```

Bigger app labels on Home, none in the dock:

```css
[data-part="app-label"] { font-size: calc(13px * var(--t)); }
[data-part="dock"] [data-part="app-label"] { display: none; }
```

Square notification cards with an accent edge (target `overlay`):

```css
[data-part="notification-card"] { border-radius: 6px; border-left: 3px solid var(--accent); }
```

## API

Token as for every route (docs/API.md "Token"). All answers are JSON with `ok`.

| Route | Does |
|---|---|
| `GET /api/mods` | `{stock, forced, suspended, v, pages, mods: [...]}` (no CSS). Each mod: the manifest fields, `kind` and `targets` (from its parts), `bundle` (the manifest's `parts`), `kinds`, `bytes`, `parts` (the `data-part` hooks its CSS selects), `assets: {count, bytes}` when it has any, `unsupported` for kinds not built yet; a mod that runs code also has `okLevel` (1 or 2), `needsOk` and `okWaiting` while its sheet waits for an unlock |
| `GET /api/mods/<id>` | `{mod}` with its `css`, its `script` when it has one, and `assets: [{path, bytes, type}]` |
| `POST /api/mods` | Make one: `{name, css?, script?, access?, permissions?, apiVersion?, description?, targets?, options?, enabled?}` (`options` is the list of option definitions) (css or script or both; targets default `["home"]`, enabled default true, but a mod with a script is saved off with `needsOk: true`). With `id`: update that mod, fields left out stay; `css: ""` or `script: ""` drops that part |
| `POST /api/mods/<id>` | Update (same as above with the id) |
| `POST /api/mods/<id>/options` | `{values: {option: value}}` (merged, `null` resets one) or `{reset: true}` -> `{id, options, values}`; rebuilds the sheets and sends the `mods` event (see "Options") |
| `POST /api/mods/<id>/enable` | `{enabled: true\|false}`. A mod that runs code and has no OK for this version answers `{ok: false, code: "needs-ok", level}` and asks the owner on the OK sheet (see "The owner's OK") |
| `POST /api/mods/<id>/ok` | Shell only (the Mods app's "Review and allow"): opens the OK sheet and answers when the owner is done. Any other caller, a token holder included, gets `code: "shell-only"`. Other codes: `refused`, `rate`, `locked`, `changed`, `no-ok-needed` |
| `POST /api/mods/<id>/delete` | Delete it |
| `POST /api/mods/<id>/duplicate` | A switched-off copy |
| `GET /api/mods/export[?id=a,b][&request=1]` | One JSON blob, format `weirdfish-mods` version 2 (see "Sharing mods"); `request=1` keeps the owner's request text |
| `POST /api/mods/export` | `{ids?, save: true, withRequest?}` writes it to `~/Downloads/weirdfish-mod-<id>-<date>.phonemod` (`weirdfish-mods-all-<date>.phonemod` for several); over 8 MB answers `code: "too-big"` |
| `POST /api/mods/import/preview` | `{blob}` or `{path}` (a `.phonemod` or `.json` file in the home folder): what an import would make, nothing saved: `{version, made, yours, mods: [{i, ok, error?, code?, name, kinds, permissions, css, script, changes, rebased, service, assets}]}` |
| `POST /api/mods/import` | `{blob}` or `{path}`, with `only: [i]` for some of them: each mod comes in new and switched off; version 2 refuses a bad mod alone (`refused: [{i, name, error}]`), version 1 refuses the whole file and keeps `enable: true` |
| `POST /api/mods/stock` | `{on: true\|false}`: Stock look (every mod paused, none deleted); turning it off clears the safe-mode note |
| `POST /api/mods/suspend` | `{ids?, reason?, stock?}`: safe mode by hand (switches those mods off, with the notification; the stock look comes on with `stock: true` or when none of the ids is an enabled mod) |
| `GET /api/mods/<id>/assets` | `{assets: [{path, bytes, type}]}` |
| `POST /api/mods/<id>/assets` | `{path, data}` (base64, a `data:` URL is fine) adds or replaces a file and answers its `url`; `{path, delete: true}` removes one. Body up to 3 MB |
| `GET /api/mods/hooks[?page=P]` | The hook registry (`shell/mods-hooks.json`): `{apiVersion, built, pages, parts, slots, events, reads, actions, permissions, removed}`, or only what page `P` has. A mod can't take the id `hooks` (nor `stock`, `health`, `export`, `import`, `suspend`) |
| `POST /api/mods/health` | Page reports from mods.js (`{page, boot}` and `{page, ok, v, problems}`), and a script's fault `{mod, error, page?}` |
| `POST /api/mods/bridge` | A script's read `{mod, page, get}`, action `{mod, page, do, args}`, store `{mod, store: "get"\|"set", key, value}` or options `{mod, options: true}`, relayed by the page (see "Script mods") |
| `GET /mods/<page>.js?level=sandbox\|page` | The enabled script mods with the OK for their current code, for that page: `{v, page, level, mods: [{id, name, access, permissions, apiVersion, code}]}` (no token, like the css) |
| `GET /mods/<page>.css` | The combined sheet (no token) |
| `GET /mods/app/<id>.css` | The css mods for app `<id>` (targets `apps` and `app:<id>`), one sheet, `ETag` the version (no token; appport serves an app its own) |
| `GET /mods/<id>/assets/<file>` | One asset (no token) |

Event: `{type: "mods", v, stock}` after every change.

Agent tools (shell/mcp/phone-tools.mjs, docs/TOOLS.md): `mod_list`, `mod_save`, `mod_toggle`.

From a shell, `phone-mod` (bin/phone-mod; linked as `~/.local/bin/phone-mod`, so it is on an agent's PATH in
Terminal) does all of this without curl: `phone-mod --help` lists the commands. It is a thin command over these
routes with the token header read for it, so every check is the server's. `phone-mod check` sends `dryRun: true` to
`POST /api/mods` (all the checks, nothing written). `--asked "the owner's words"` and `$PHONE_AGENT` fill `createdBy`
(sent as `asked`) only when no agent turn is running. `phone-mod wait <id>` polls `GET /api/mods/<id>`, which has
`watching` while the safe-mode watch is on that mod and `okRefusedAt` after the owner's last Don't allow. Exit codes:
0 done, 1 usage or no server, 2 refused by a check, 3 waiting for the owner's OK, 4 the owner said no, 5 switched off by
safe mode, 6 no such mod.

```sh
phone-mod hooks home
phone-mod make css --name "Orange status bar clock" --asked "make the clock orange" clock.css
phone-mod list
```

With curl:

```sh
H=@$XDG_RUNTIME_DIR/phone-api-header
curl -s -H "$H" -H 'Content-Type: application/json' 127.0.0.1:7777/api/mods \
  -d '{"name":"Orange status bar clock","description":"The status bar clock in orange","css":"[data-part=\"status-clock\"]{color:#ff8a3d}"}'
curl -s -H "$H" 127.0.0.1:7777/api/mods
```

## Script mods (server side)

A script part is `mod.js`, one ES module of 128 KB at most, beside the css or instead of it, on the same targets. The
design and the `mod` object are in docs/MODS-V2.md "Script mods"; the pages run them ("Script mods on the pages"
below).

- Checks on save: the text (not empty, 128 KB, no NUL), `node --check` as a module (an error names the line),
  `access` sandbox or page, every permission in the hook registry's `permissions`, `apiVersion` no newer than the
  registry's, and no page-access script on the lock screen.
- Saved switched off with `needsOk`; switching it on asks for the owner's OK (below). Any change to the code, access,
  permissions or targets needs a new OK.
- `GET /mods/<page>.js?level=sandbox|page` lists only mods that are on and have the OK for exactly this code. The
  stock look lists none.
- The bridge (`POST /api/mods/bridge`): a sandboxed script can't reach the API, so the page relays its `mod.get` and
  `mod.do`. The server checks that the mod is on, has its OK and runs on that page, that the read or action is in the
  registry and that its permission is one the mod has. Rates: 120 messages a second per mod (bursts to 240), and a
  minute's cap for actions the owner notices (notify 10, ask 3, toggle 30, open-app 30, navigate 30). The work is done
  in the server with the automations' lock rules: on a locked phone no app opens, nothing navigates, and only the
  flashlight toggles. Reads: battery, time, network (on and connected, never the network's name), media, weather,
  appearance, device, notifications (counts per app, never the text). `calendar.next` answers `unavailable` for now.
  `call-service` (`{path, method?, body?}`) calls the mod's own background part (see "Service mods" below).
- Faults: the runtime reports `{mod, error}` to `/api/mods/health`. Three in the watch window after that mod changed,
  or ten in an hour, switch off that mod alone ("it kept failing with: ..."), with no stock look and the other mods on.
- Export (version 1) still carries css-only mods.

## Script mods on the pages

`shell/ui/mods.js` loads `GET /mods/<page>.js` for both levels at start and on every `mods` event, starts the new mods,
and stops the ones that went or changed, with no reload.

- **Sandbox** (the default): each mod gets its own `<iframe sandbox="allow-scripts">` on `shell/ui/mods-frame.html`.
  It has no shared origin (no cookie, token or API) and a policy with no network, images or styles. One frame per mod,
  so a message always counts for the mod whose frame sent it; one mod can't use another's permissions. The code runs as
  a module from a blob, with `mod` as a global. A default export that is a function is also called with it
  (`export default (mod) => {...}`).
- **Page**: a module in the page itself, with `const mod = ...` on its first line (line numbers in errors still match).
  It gets the same `mod` object. Not on the lock page.
- `mod.part(name)` handles keep what they did as rules: `text(s)`, `style({...})` (merged; a null value drops one),
  `class(add, remove)`, `attr("data-mod-x", v)`, `remove()` (hidden), `reset()`, `add(where, piece)` (before, after,
  start or end; returns a handle with `text`, `style`, `set` and `remove`), `onTap(fn)`, `onHold(fn)`, `rect()`,
  `count()`. A rule is put back when the page draws the part again (the status bar is rebuilt with innerHTML), and every
  rule is undone when the mod stops. A piece is data (`div`, `span`, `img` from a `data:` picture or the mod's assets,
  simple `svg`), at most 200 parts, and styles refuse `url()` and imports.
- Events: `tick.minute`, `tick.second`, `page.show`, `page.hide`, `lock`, `unlock`, `notification` (the app only),
  `app.open`, `app.close`, `app.screen` and `app.back` (in apps, above), and `battery`, `network`, `media` and `theme`. The last four are read through the bridge when
  the page hears a charger or controls change and once a minute, so the mod's permission counts. Each is sent only when
  it changed. `service` brings what the mod's background part sent (`POST /api/mods/service-event`) to that mod
  alone. `options` fires when the owner changes one of the mod's options (the runtime asks the bridge again on each
  `mods` event and fires it when the values changed).
- `mod.get`, `mod.do`, `mod.store.get/set` (64 KB, `<id>/store.json`) and `mod.options` go to `POST /api/mods/bridge`.
  The battery read has `minutesLeft` and `minutesToFull` (batterydetails.mjs; null until it has a rate).
- `mod.every(s, fn)` and `mod.after(s, fn)`: one second at least, 30 per mod, waiting while the page is hidden or the
  screen is off.
- Message budget: 120 a second per mod with bursts to 240, checked on the page too. A mod that keeps going over is
  reported once as a fault.
- Faults: an error thrown in the module or a callback, or a rejection it left unhandled, goes to
  `POST /api/mods/health {mod, error, page}` (20 a minute at most from a page). The server switches that mod alone off
  and posts the notification.
- Slots (`mod.slot(name).add(fields)`): see "Slots" below.
- Known limit: a sandboxed frame can still navigate itself, and that one request leaves the phone. The page sees the
  second load, reports "it left its frame" and removes the frame. A page-access mod can change the DOM directly, and
  only what it did through `mod` is undone when it stops.

### Slots

A slot is a place where a mod adds a piece of its own that the stock code lays out. The mod gives fields, never markup,
and `shell/ui/mods.js` builds the piece in the stock look, so it follows the theme, the text size and dark mode. It is
kept as a rule on the slot's part, comes back when the page draws that part again, and goes with the mod, live.
`add(fields)` returns a handle with `set(fields)` (merged into the fields it has; the piece keeps its place) and
`remove()`. A mod has at most 4 pieces in one slot. Icons are short text (up to 4 characters) or a piece, usually an
`img` from the mod's assets. Built:

| Slot | Page | Fields | Where |
|---|---|---|---|
| `control-center.tile` | overlay | `label` (required), `icon`, `sub`, `on`, `size` (`s` or `l`), `onTap`, `onHold` | A stock `.tile` at the end of the `cc-grid` part, `.on` in the accent color. Hidden while the grid is edited and never saved in the layout (overlay.js syncLayout skips it) |
| `lock.widgets` | lock | `text` or `icon`, `sub`, `onTap`, `onHold` | A chip in one row (`.mod-lock-row`) right after the `lock-clock` part, in the clock's color |
| `status.left` | home | `text` or `icon`, `onTap` | After the `status-clock` part |
| `status.right` | home | `text` or `icon`, `onTap` | At the start of the `status-icons` part |

The status slots are drawn on the home page's bar only, not yet on the native bar over apps. `home.widget`,
`shade.section`, `search.source`, `settings.row` and `app.header-action` are in the registry with `"built": false`
and answer `unavailable`, as does a slot on another page. The registry's `built` flags and `fields` are checked against
mods.js by `shell/test/mods.test.mjs`; the harness state `mods-slots` shows a tile (tapped on, hidden in edit mode) and
two lock widgets, each gone at once when the mod is switched off, with the ready check still reporting a sheet that
hides the lock clock.

```js
let on = false;
const t = await mod.slot("control-center.tile").add({ label: "Focus", icon: "◎", sub: "Off",
  onTap: async () => { on = !on; await t.set({ on, sub: on ? "On" : "Off" }); } });
```

## The owner's OK (mods that run code)

A CSS mod only changes how things look, so it needs nothing. A mod with a script, patch or service part can't be on
until the owner allows it on the protected OK sheet (shell/mods.mjs `requestOk`). The OK is for one exact
version: `approved: {hash, at, method}` in the manifest, where the hash is sha256 over the parts (kind, targets,
access, apiVersion, permissions), the CSS and every code file. Changing any of those turns the mod off until the owner
allows it again. A new name or description doesn't. A mod that loads with an OK for some other hash loads off.

- Level 1, a script with `access: "sandbox"`: Allow / Don't allow, a tap on the sheet.
- Level 2, a page script, a patch or a service: "Confirm it's you" (fingerprint or passcode). With no passcode set it
  falls back to the tap.

The sheet runs on the session lock surface (docs/SECURITY.md, Confirm it's you), so nothing else can draw over it or
send it input. It shows who made the mod and from which request, what it reaches in plain words, its permissions (from
the registry's wording) and, for level 2, that the mod is as powerful as an agent. Only the sheet's own connection
(phone-locker) can tap Allow; an API token can't.

Switching a code mod on (the app, `mod_toggle`, the API) opens the sheet. An agent can't open it any other way, and
`POST /api/mods/<id>/ok` is for the phone's own screens only. Limits: 3 asks per mod an hour. A Don't allow is final
for the agent's turn (the owner can still ask from the Mods app). While the phone is locked the ask waits, posts "A mod
is waiting for your OK" (it opens the Mods app on that mod) and the sheet opens after the unlock. A mod that changes
while its sheet is up isn't allowed (`changed`).

## Patch mods on page and server files

A patch part keeps, per file, the stock file it was made against and the file as the mod wants it, in
`<id>/patch/base/<path>`, `<id>/patch/changed/<path>` and `<id>/patch/patch.diff` (`shell/modpatch.mjs`, docs/MODS-V2.md
"Patch mods"). This OS serves patches to page files (`shell/ui/**`, `apps/**` and `theme/**`) and loads them into the server
(`shell/**/*.mjs`, `shell/*.json`, below) and runs them in the native programs that `bin/phone-launch` starts (level C,
"Patch mods on native programs" below). A patch on any other Python, Lua, `bin/` or unit file is listed with
`unsupported`.

- **Built, never written into `~/phone`.** The enabled patch mods (with the owner's OK; a patch is level 2) are laid onto
  stock, oldest first, with a three-way merge into `mods/.built/<path>`. The file handler on 7777 and the app port
  serves the built copy in place of the stock file (`ETag: "p-<hash>-<build>"`), never in the stock look, with a
  `STOCK` file or for a protected path. `git status` in `~/phone` stays clean.
- **Stale stock.** Each serve compares the stock file's size and mtime with what the build saw. A changed stock file
  (an update, `phone-push`, an agent's stock edit) is built again before anything is served: a clean merge keeps the
  mod on, fitted to the new stock, with its OK (`fitted: {at}` in its manifest); a conflict, a gone file, a merge that
  doesn't parse or a protected file switches it off with the reason the owner reads ("The OS update changed the same
  lines of the home screen's code (app.js) that this mod changes."); a stock file that already has the change switches
  it off as absorbed ("The OS now includes this change").
- **Reload.** A build that changes a served file sends the live-reload event for its path (`{type: "reload", path,
  mods: true}`), so the pages that load it reload as for a stock edit.
- **Safe mode.** A failed ready check or two unclean starts of a page switch off the patch mods on that page's files
  (and `theme/`) first, alone; css and scripts stay on. An app's failed check does the same for patches in
  `apps/<id>/`.
- Making and changing one: `phone-mod make patch`, `mod_save` with `files` or `diff`, or `POST /api/mods/patch`
  (below). `POST /api/mods` refuses to save over a patch mod.

### Making a patch mod

An agent edits the files in `~/phone` as for a stock change and checks the result on the screen. Then:

```
phone-mod make patch --name "Compact shade" [PATH...]      # PATH left out: every changed file in ~/phone
phone-mod make patch --name "Compact shade" --from-diff FILE|-
phone-mod make patch --id compact-shade [PATH...]          # a new version of that mod (the OK again)
```

`make patch` asks the server which of the edited files can be patched, reads them, puts the stock files back
(`git checkout HEAD -- PATH`) and sends the edits to `POST /api/mods/patch {id?, name, files: [{path, changed}]}`. The
server takes each file's base from the stock file as it is now, checks the paths, syntax checks each changed file,
and runs a trial build with the enabled patch mods (an overlap is refused: "It changes the same lines as your mod
..."). The mod is saved switched off; `phone-mod enable` asks the owner's OK (level 2). When the server refuses, the
edits are written back into the files. Files that can't be patched stay as they are and are listed with "this needs a
stock change": protected files, new, deleted or renamed files, and native files the launcher doesn't start. `git status`
in `~/phone` is clean afterwards when every edited file was captured. `--dry-run` checks everything and saves nothing.
`mod_save` takes the same as `files` ([{path, changed}]) or `diff`; `{checkPaths: [path]}` on the route only checks.

**Repair.** A patch mod switched off by an update ("The OS update changed the same lines of ...") is fixed with
`phone-mod rebase <id>`: it prints, per file, what the OS changed since the mod was made and what the mod changes,
and writes the three-way merge into the file in `~/phone`, with conflict markers (`<<<<<<< the OS now`, `|||||||
the mod's base`, `=======`, `>>>>>>> the mod`) where both changed the same lines. It refuses a file that already has
edits. The agent resolves the markers, checks the screen, and runs `phone-mod rebase <id> --save`, which captures the
files into the mod as `make patch --id` does and puts stock back. The owner gives the OK again.
`GET /api/mods/<id>/rebase` -> `{state, reason?, files: [{path, plain, base, changed, stock, merged, conflict, fits}]}`.

Tests: `node --test shell/test/phonemodpatch.test.mjs`.

### The server's own modules

phone-server starts as `node --import shell/mods-loader.mjs shell/server.mjs` (systemd/phone-server.service). The
loader (stock, on the deny list, it imports no shell module) reads `mods/.built/.manifest.json`, which the build writes
with each built file's stock size and mtime, mod ids and sha256, and hands node the built source of each patched
module while its URL stays the stock path, so relative imports and `import.meta.url` don't change. It never builds.
It loads nothing, all or none, with `PHONE_MODS=off`, a `STOCK` file, the stock look, a stock file changed since the
build, or a built file whose sha256 isn't its build's.

- **Restart.** A build whose server files differ from what the running server loaded restarts phone-server once, 15 s
  after the last change (`PHONE_MODS_RESTART_MS`). `GET /api/mods` -> `server: {loaded, ids, restart, why?}`.
- **Start guard.** `mods/boot.json` counts starts with the same set of server patches that didn't get an HTTP answer
  from the server within 30 s (`PHONE_MODS_START_MS`); such a start ends with exit 75 and systemd starts it again. A
  patched module that throws at import counts the same way. After two failed starts the third starts stock and leaves
  `fallback: {ids, reason}`; mods.mjs then switches those mods off ("the phone's server did not start with it", by the
  start guard) and the owner is told. A new build (another set of patches) starts the count at 0.
- Tests: `node --test shell/test/modsloader.test.mjs` (the loader on a small server) and `shell/test/modsbuilt.test.mjs`.

## Safe mode

For 3 minutes after a mod is made, changed or switched on (or the stock look is turned off), the server watches:

- the page's ready check: `mods.js` compares the page's main parts (status bar, clock, pager, dock area, Settings on
  home; the trays and banners on overlay; the lock screen, clock, date and pill on lock) with the mods sheet off and
  on, and reports a part that stock shows and the mod hides (display none, invisible, faded out, zero size,
  transparent or tiny text);
- the home page starting twice (a web process that crashed and came back);
- `phone-shell`'s log (`web process ended`, a hang report, overlay scripts that did not start) and its PID (a restart).

Any of these switches the changed mods off (marked `suspended` with the reason) and posts a notification from Mods
naming them that opens the Mods app. The other mods stay on (v2): the stock look comes on only when no enabled
mod can be named for the fault. A ready check that fails outside the watch window turns off every mod for that page.
`state.json` keeps the last stop as `suspended: {at, reason, ids, names, stock}`; switching one of those mods back on or
deleting it takes it out, and turning the stock look off clears it. To start in stock by hand: open a page with `?mods=off` (or `?stock=1`), call
`POST /api/mods/stock {"on":true}`, or `touch ~/.local/share/phone/mods/STOCK` and restart phone-server.

## The Mods app (apps/mods)

Where the owner manages mods. It is on Home like any other app (owner 2026-11-27: "Mods on home screen as app"; until
then its manifest said `"home": false` and it started in the App Library only). Settings >
Appearance > Mods opens it (the row shows how many are on), and so does the safe-mode notification and the old deep
link `POST /api/navigate {"view":"settings","section":"mods"}`. `{"view":"app","app":"mods","link":"mod=<id>"}` opens one
mod's page. It runs on the shell's origin (appport.mjs `SHELL_APPS`), like Agents.

- **Stock look** at the top: on pauses every mod at once, none deleted. When safe mode turned mods off, a note under it
  says when, which mods and why (and whether the others stayed on). A STOCK file (above) locks the switch on and says so.
- **The list** (v2): each mod with its name, what kind it is in plain words ("Look" for css, "Adds behaviour" for
  a script, "Changes the OS's code" for a patch, "Runs in the background" for a service), what it reaches (the
  `data-part` hooks its css and script use, the files a patch changes in plain words such as "The home screen's code",
  "a background program"; else the pages it applies to) and its switch. Under that, when it isn't plainly on or off:
  "Waiting for your OK", "Turned off: <reason>" in red, or "Now part of the OS".
- **After an update**: for three days the check's result sits on top of the list ("After the OS update of
  Oct 18", the result line, how many were fitted and how many the OS now includes), from `update` in `GET /api/mods`.
- **A mod's page** (tap a row): On, then a note when it is turned off (why, when, by safe mode, the start guard or the
  update; **Try again** switches it on, **Ask the agent to fix it** opens the ask sheet with "Fix my mod “name” (id).
  <reason>." filled in), "The OS now includes this change" when an update absorbed it, or "Parts of it may not show"
  when an update took away hooks it uses. Then its description, "You asked" (the request that made it) and "Last
  change", Details (kind, changes, applies to, made when and by which agent, OS version), **What it reaches** (screen
  parts, a background program with "Running now" from `GET /api/mods/<id>/service`), **Permissions** in plain words
  from the registry, **Options** (a control per option, set live; see "Options"), the CSS and the script (monospace, scrolls both ways, selectable), for a patch **Changes
  to the OS's code** (each file in plain words with its level and +/- counts, and its diff in color, from
  `GET /api/mods/<id>/changes`), and **Update history** (newest first, up to 12: "Still worked after the OS update of
  Oct 18", "Fitted to the OS update of Oct 18", "The OS update of Oct 18 now includes this change", "Turned off after
  the OS update of Oct 18: <reason>"),
  Duplicate (a switched-off copy, then its page), Save to Downloads (toast with Share), Share (the share sheet), Delete
  mod (confirm sheet; it can't be undone).
- **New mod** (+ in the header) and the empty state's "Ask the assistant to make one": the ask sheet opens on Home with
  "Make a mod that " in its field (`POST /api/navigate {"view":"ask","text":...}`, docs/ASK.md); the owner finishes the
  sentence and Go sends it.
- **More**: New mod, Import a mods file (a picker that starts in Downloads with mods files first, and moves through
  its folders and the other places in Files), Paste a mod (the export's text), Export all. Every import opens the
  preview first (see "Sharing mods").
- Live: the `mods` event redraws the list and the open mod page. Back closes sheets, then the mod page, then the app.
- Harness states `mods-app`, `mods-app-detail`, `mods-app-paused`, `mods-app-empty`, `mods-app-ask`, and for v2
  (`--state mods-v2`, 450 wide) the table below (port/tools/harness). Icons: `apps/mods/make-icons.py`.

| State | Where | Harness screen |
| --- | --- | --- |
| Kinds, reach, On, Off, Waiting for your OK, Turned off, Now part of the OS, the update line | the list | `mods-v2-list` |
| A patch mod: files, levels, diffs | its page | `mods-v2-patch` |
| Update history ("Fitted to the OS update of ...") | its page, end | `mods-v2-history` |
| Waiting for your OK, permissions in plain words | a script mod's page | `mods-v2-waiting` |
| Turned off with the reason, Try again, Ask the agent to fix it | its page | `mods-v2-off` |
| The OS now includes this change | its page | `mods-v2-absorbed` |
| A background program, Running now | a service mod's page | `mods-v2-service` |
| Turned off by safe mode (Stock look on) | the list | `mods-app-paused` |
| Import preview: the OS versions, a script mod, a patch fitted to this phone, a switch per mod | Import | `mods-v2-import` |
| A refused patch with Ask the agent to adapt it, the Import button | Import, end | `mods-v2-import-end` |

## Sharing mods

A mod's page has Save to Downloads and Share; More has Export all; agents use `phone-mod export`. The file is JSON,
`weirdfish-mods` version 2, up to 8 MB, named `weirdfish-mod-<id>-<date>.phonemod`. The `.phonemod` extension is its
own type, `application/x-phone-mod` (a subclass of JSON), so Files and the share sheet offer Mods for a mods file and
leave every other `.json` to its usual app:

```
{format: "weirdfish-mods", version: 2, exported, os: "<this OS version>", mods: [{
  id, name, description, kinds, targets, created, osVersion, css?,
  script?: {code, access, permissions, apiVersion},
  patch?: {files: [{path, base, changed}]},           // the stock text it was made on and its changed text
  service?: {files: {name: base64}, memoryMB, cpuPercent, permissions},
  assets?: {path: base64}, createdBy?                 // createdBy only with --with-request / request=1
}]}
```

Left out: the owner's request text (unless asked), option values, approvals, history, the safe-mode state.

Importing always goes through the preview in the Mods app: name, kind, what it reaches, permissions in plain words,
the css and script, a patch's changes as diffs against this phone's files, the number of pictures and fonts, and "Made
on OS version X, yours is Y". Nothing is saved before Import. With several mods each has a switch, so the owner can take
some of them. Ways in: More > Import a mods file, Paste a mod, "Open with Mods" from Files or the share sheet
(`bin/phone-mods FILE`, handler `share/applications/phone-mods.desktop` for `application/x-phone-mod`, linked into
`~/.local/share/applications`; the type is `share/mime/packages/phone-mod.xml`, copied into
`~/.local/share/mime/packages` and then `update-mime-database ~/.local/share/mime`; the extension is also in the
Files and share sheet tables, `shell/files.mjs` and `shell/share.mjs` `MIME`). It opens
`{"view":"app","app":"mods","link":"import=<path>"}`. A plain `.json` mods file (an older export, one sent by hand)
imports through More > Import a mods file or `phone-mods FILE.json`; Mods is never the default app for `.json`.

- Every mod comes in new (a fresh id when the id is taken), switched off, made by "Imported". One that runs code asks
  for the owner's OK when it is switched on, and the sheet says "From a file".
- A patch made on another OS version is laid on this phone's file with the same three-way merge as an update:
  its `base` and `changed` against the file here. A clean merge is shown as "Fitted to your version of the OS" and
  passes a trial build before Import is offered. A conflict refuses that mod with "its change to X doesn't fit this
  phone's version of it" and **Ask the agent to adapt it**; a change the OS already has refuses it as included.
- One bad mod refuses that mod only; the others come in. Version 1 files (css only) import as before: all or nothing.

## Service mods: a background program

A service part is a small program that runs while the mod is on: `<id>/service/` holds `main.mjs` or `main.js` (run
with node), `main.py` (python3) or an executable `main`, and up to 50 files (2 MB). `shell/modservice.mjs` runs it.

- **Make one.** `phone-mod make service --name N [--memory MB] [--cpu PCT] [--permission run:background] DIR` sends the
  folder's files to `POST /api/mods/service` (`{id?, name, description?, files: {rel: text | {base64}}, memoryMB?,
  cpuPercent?, permissions?}`). Each `.mjs`, `.js`, `.py` and `.json` file must parse. With `--id` it replaces the
  program of an existing mod, which keeps its css and script parts; a later `POST /api/mods` save of that mod keeps the
  service part. It runs code as the owner's user, so it is level 2 and saved off until the owner's OK for this version.
- **Runs as a user unit.** On the phone each one is `phone-mod-<id>.service`, started with `systemd-run --user` with
  `MemoryMax` (16 to 512 MB, 150 by default), `MemorySwapMax=0`, `CPUQuota` (5 to 100%, 20 by default),
  `Restart=on-failure` after 2 s and `OOMPolicy=stop`. It runs only while the mod is on, has the OK and the stock look
  is off; switching the mod off, deleting it, the stock look or a changed program stops it (a changed one restarts).
  Off Linux (tests) the spawn backend runs it as a child process with the same rules.
- **Environment.** `PHONE_API` and `PHONE_API_HEADER` (the token line, as for agents), `PHONE_MOD_ID`, `PHONE_MOD_DATA`
  (`<id>/data/`, its own files) and `PHONE_MOD_SOCKET` (`$XDG_RUNTIME_DIR/phone-mods/<id>.sock`), where it listens with
  HTTP.
- **Its routes.** `/api/mod/<id>/<path>` on 7777 goes to that socket (with the phone's token check; the token, cookies
  and similar headers are not passed on). 503 when it isn't running. Calls other than GET are logged with the
  `X-Phone-Mod` header when one is sent. The mod's script reaches it with `mod.do("call-service", {path, body})`.
  `POST /api/mods/service-event {mod, data}` (16 KB) sends `data` to that mod's script as the `service` event.
  `GET /api/mods/<id>/service` tells whether it runs, is paused, and how often it restarted.
- **Screen off.** A service without the `run:background` permission is paused (`systemctl --user freeze`) while the
  screen is off or on the always-on display (`$XDG_RUNTIME_DIR/phone-screen`), and goes on when the screen does.
- **Faults.** Every 20 s the server reads the unit's restart count and result. Five restarts in 10 minutes ("Its
  background part kept stopping (5 times in 10 minutes).") or a memory kill switch that mod off alone, with the reason
  in the Mods app.
- Not built yet: a service adding agent tools, voice commands, automations or a schedule.

## After an update

`mods.afterUpdate({kind, from, to, restart})` in `shell/mods.mjs` (docs/MODS-V2.md "What happens at update time").
`updates.mjs` runs it after a package install (also a partial one) and after "Undo this update"; `shell-update.mjs`
asks for it before a shell update or undo starts. Other processes use `POST /api/mods/after-update`.

- **Static check.** Every enabled mod is checked again against the rules and the hook registry as they are now. A mod
  whose pages, css, script, API version, permissions or service program no longer pass goes off with the reason ("The
  update removed what it uses (read:battery)."). A `data-part` the registry no longer has, in the css or in a
  script's `mod.part("...")`, is only marked: `hooksGone: [names]` in the mod, and the ready checks decide.
- **Rebase.** Every patch part is built again on the new stock before a patched file is served (see "Patch mods"):
  fitted, now in the OS (absorbed) or off with its reason.
- **Update watch.** Then every enabled mod is watched until each page with a mod on it has sent one good ready check
  and each service has run a poll without restarting, or for ten minutes of screen-on time
  (`$XDG_RUNTIME_DIR/phone-screen`). A failure switches off one stage of the watched mods that reach the failing page,
  most able to break things first: patches, then page scripts and services, then sandboxed scripts, then css. The
  watch goes on over the rest, so the next failure takes the next stage. A restart of phone-shell or a hang in its log
  does the same over every watched mod. A mod changed during the watch joins it.
- **Across a restart.** With `restart: true` (the phone needs a reboot, or the shell update tool may restart
  phone-server), only `mods/pending-check.json` is written. `load()` runs the check at the next start, and
  `patched()` waits for it, so no stale patch is ever served. When the shell update tool restarts only the pages,
  `GET /api/updates/shell` runs it once the tool is done (`runPending()`).
- **The result.** `{checked, kept, rebased, absorbed, suspended: [{id, name, reason}], marked, line}`, where `line` is
  "All 9 mods still work" or "1 mod was turned off: Compact shade. Open Mods". `GET /api/mods/update-check` returns it
  with the running watch, and one notification is posted when anything went off (not one per mod).
- **Where it shows.** `GET /api/updates` and `GET /api/updates/shell` carry it as `result.mods`
  (`shell/modscheck.mjs` `modsResult`: `{line, checked, kept, rebased, absorbed, suspended}`), with the reason in the
  line when one mod went off ("1 mod was turned off: Compact shade, because ..."). After a restart the check that ran
  at the next start joins the result, never an older check (`laterCheck`; a shell update's start time is in
  `shell-update.started`). Settings > Software update shows it under the last update, with Open Mods when a mod went
  off. An agent turn whose changes reach a file a patch mod changes runs the check with `kind: "turn"`
  (server.mjs `modsAfterTurn`), and so does an undone turn while any patch mod exists.

## Patch mods on native programs

Level C files run in a native program only where `bin/phone-launch` starts it. `shell/modpatch.mjs` `LAUNCHED` lists
each such program, its unit and the `shell/` modules it imports; on this OS that is the home screen:
`shell/phone-shell.py` with `cameraview.py`, `gpuwatch.py`, `motion.py` and `motiond.py`
(`shell/test/phonelaunch.test.mjs` checks the list against the imports). phone-shell runs through the launcher by the
drop-in `systemd/phone-shell.service.d/launch.conf`, linked as
`~/.config/systemd/user/phone-shell.service.d/launch.conf`; `motion.py` starts motiond through it too.

- **No patch, no change.** The launcher execs the stock program with the unit's old command line (same PID, nothing
  left running). It is stock and on the deny list, as are the lock screen's programs (`phone-locker.py`,
  `fprint-helper.py`, `alarmd.py`) and the shell, locker and server units.
- **With a patch** it reads `mods/.built` as the server's loader does (stock size and mtime as at the build, the
  build's sha256; otherwise stock). A Python program runs in the launcher's interpreter from the built source with
  `__file__`, `sys.argv[0]` and `sys.path[0]` the stock paths; a patched module it imports loads the same way. No
  bytecode is written next to stock. A shell script runs as `sh -c SOURCE STOCKPATH ARGS`, so `$0` is the stock path.
  A program only takes the patches of files it runs or imports.
- **Start guard.** While patched code runs, the launcher stays as a small parent that forwards signals and ends the
  way its child ended. `mods/boot-c/<path>.json` counts starts that didn't reach the healthy mark (still running after
  30 s, exit 0, or asked to stop). After two in a row with the same patches the third start runs stock and writes a
  fallback; `shell/mods.mjs` (watching that folder) switches those mods off ("the home screen did not start with it",
  `suspended.by: "start guard"`, `suspended.program`) and posts the notification. Measured on the phone (2026-11-21):
  a broken phone-shell patch gave two failed starts and stock on the third, about 7 s with the lock screen back.
- **Restarts.** A build that changes what a launched program would run (compared with the last manifest on disk, so a
  server start restarts nothing) restarts its unit 15 s later, once; `GET /api/mods` shows it as
  `server.launchRestart`.
- **Making one.** `phone-mod make patch` takes launched programs' files like page and server files and says the
  program restarts by itself once the mod is on (the window manager's settings reload instead).

### The daemons and the window manager

The same launcher starts the phone's other daemons, each by a drop-in `systemd/<unit>.d/launch.conf` (linked file by
file into a real `~/.config/systemd/user/<unit>.d/`, as `rootfs/build-rootfs.sh` does, so release drop-ins sit beside
it). `LAUNCHED` now has:

| Program | Unit | Imports that load through it |
|---|---|---|
| `shell/idled.py` | phone-idled | `audio_probe.py`, `refreshgov.py` |
| `shell/rotate.py` | phone-rotate | |
| `shell/memd.py` | phone-memd | `audio_probe.py`, `memd_policy.py` |
| `shell/thermald.py` | phone-thermald | |
| `shell/notifyd.py` | phone-notifyd | |
| `shell/hapticd.py` | phone-hapticd | |
| `shell/autobright.py` | phone-autobright | `ssclight.py` |
| `bin/phone-gyrod` | phone-gyrod (socket activated) | |
| `bin/keyboard-theme` | phone-keyboard-theme (oneshot) | |
| `hypr/hyprland.lua` | none: `hyprctl reload` | |

- A module two programs import (`audio_probe.py`) restarts both units (`MP.launchedAll`).
- Socket activation: the patched child gets `LISTEN_PID` set to its own pid, since systemd named the launcher.
- Never patchable (DENY and the launcher's own list): `shell/agentd.py` (the agents' virtual finger, which must keep
  refusing the confirm sheet), `bin/phone-location-agent` (the location privacy gate), their units, and the
  `launch.conf` drop-ins themselves. The kernel's thermal limits are not in `thermald.py`, so a heat-policy patch
  can't take the silicon past them.
- **hyprland.lua** is a config the compositor reads, not a program, so there is no process to guard:
  - When the mod is saved and at every build, the patched file is checked with `luac -p` and then
    `Hyprland --verify-config` (`shell/modpatch.mjs` `luaCheck`). Verifying runs the file's top-level code, so it
    loads through a wrapper that turns `hl.exec_cmd`, `os.execute`, `io.popen`, file writes, removes and renames into
    no-ops. A call to something that isn't there ("attempt to call a nil value") refuses the patch with that line.
  - The stock `hypr/hyprland.lua` starts with a few lines that, only when `mods/.built/hypr/hyprland.lua` exists, ask
    `bin/phone-launch --config hypr/hyprland.lua` whether it is current (same checks as for programs), `dofile` it and
    stop there. If it fails to load anyway, the rest of the stock file runs in the same load and
    `--config-failed` writes the fallback at once; the server turns the mod off ("the window manager did not load with
    it") and reloads.
  - Applying is `hyprctl reload`, never a compositor restart, so the owner's session stays. A reload also resets what
    was set at runtime with `hyprctl eval` until its owner sets it again (as any push of hyprland.lua does).
- Measured on the phone (2026-11-21): a stock restart of each daemon through its drop-in came back clean with the same
  command line; good patches ran in hapticd and in phone-gyrod started by a socket client; a broken hapticd patch
  failed twice and the third start was stock with the fallback; `--verify-config` with the launcher took a good
  hyprland.lua patch and fell back to stock for a broken one; a stock `hyprctl reload` with the new first lines had no
  config errors.

## Adopting local changes

A stock change an agent made on the phone (a commit or an edit in `~/phone`) stops shell updates
(`phone-shell-update check` says `diverged` or `dirty`). `phone-mod adopt` turns those changes into patch mods:

- **The publisher's commit:** `--base REF`, else the branch in `/etc/phone/shell-update.conf`, fetched. The local
  changes are everything from the merge base (the publisher's commit the phone was on) to the work tree.
- **Grouping:** commits that touch the same patchable file become one mod, named from the first commit's message
  ("... (and 2 more)"). Uncommitted edits count as one more commit, "Edits not committed".
- **Listed apart** (`left`): new, deleted or renamed files, protected files, and native files no launcher runs. New
  apps under `apps/<id>` are listed as `apps` (there is no owner's apps folder yet). Documentation and tests
  (`docs/`, `*.md`, `shell/test/`) are `skipped`: they change nothing on the phone.
- **Dry run by default.** It prints the plan (`--json` for the object) and changes nothing.
- **`--apply`** refuses while anything is in `left` or `apps` unless `--leave-out` is given. Then, in order:
  1. It asks the owner ("Confirm it's you", `POST /api/auth/confirm`). A no changes nothing (exit 4).
  2. It keeps everything: the branch `local-before-adopt-<time>` at the old HEAD, and `refs/phone/adopt-<time>-edits`
     (a `git stash create` commit) for uncommitted edits.
  3. It runs `git reset --hard` to the merge base. Never to the publisher's newer commits: Software update installs
     those, signature checked.
  4. It saves each group as a patch mod against that stock. They're off until the owner's OK, as any patch.
  5. It restarts what the reset changed (the same table as `bin/phone-shell-update`, the server last).
- Switched on, a mod gives back the file as it was. A mod the server refuses (for example a syntax check) is listed
  under `failed`; its change stays on the backup branch.

**In Settings.** Software update > Shell shows "Turn local changes into mods" while the shell is `dirty` or
`diverged`. "Look at them" runs the dry run (`POST /api/updates/shell/adopt-plan`) and lists each mod, what can't be
a mod, and the documents and tests left behind. "Make the mods" (a second tap arms it; "leave the rest out" when
something can't be a mod) runs `phone-mod adopt --apply --json` in the user unit `phone-mod-adopt`
(`POST /api/updates/shell/adopt`), since it may restart phone-server. The owner confirms on the protected sheet; the
page follows `GET /api/updates/shell` `adopt: {running, result, error}` and offers Open Mods when mods were made.

Tests: `shell/test/phonemodadopt.test.mjs` (a scratch publisher repo and clone), `shell/test/shelladopt.test.mjs`
(the Settings routes with a fake phone-mod).

## Later (not built yet)

- Level C for the other daemons (idled, rotate, memd, ...), `bin/` tools, `hypr/hyprland.lua` and unit files: each
  needs its unit (or caller) moved onto `bin/phone-launch` and a row in `LAUNCHED`. The trial rebase on
  the check page before a shell update, and the check at the end of an agent turn that changed a file under a patch
  mod (`afterUpdate({kind: "turn"})`).
- Slots (status items) on the status bar over apps (scripts can't run there: it is GTK, css only).
- The slots `home.widget`, `shade.section`, `search.source`, `settings.row` and `app.header-action` (#279
  follow-up).
- Importing from anywhere but Downloads or pasted text (a general file picker). (Script mods and the voice route,
  "turn off my mods", are built: see above and shell/assistant-intents.mjs `modsIntent`.)
