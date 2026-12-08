# Design system

How everything on this phone should look, move and behave, so that an app, a widget or a theme an agent builds fits
next to the ones that shipped. Read it before building any of those, then run the validator (section 9).

2026-11-07 (passcode lane), from the owner's request for an iOS HIG style system. Every number here is in
`docs/design/tokens.json`, which the validator reads. The code that implements it: `theme/theme.css` and
`theme/themes/*.css` (colour and shape), `theme/app-kit.css` and `theme/app-kit.js` (apps), `shell/ui/style.css` and
`shell/ui/choice.js` (the shell). The motion numbers come from the ui lane's audit and the component rules
from its Settings consistency pass.

This file is the reference. docs/APP-DESIGN.md (the 2026-10-29 app standard), docs/APPS.md (how to build an app) and
docs/THEMES.md (theme files) go into more detail on their subjects. Where they disagree with this file, section 10
lists the differences and which value wins.

## 1. Principles

1. **One system.** An app should feel like part of the phone. It uses the same title, rows, sheets, Back gesture
   and motion as Files or Settings. If you're tempted to invent a control, check section 4 for one that already
   does the job.
2. **Content fills the screen.** One app at a time, edge to edge, from the status bar to the home pill. Nothing
   behind it ever shows: no wallpaper, no home screen, no blank frame while loading.
3. **The owner's choices win.** Theme, accent, light or dark, Bold text, Increase contrast, Reduce motion and the
   display size all change at runtime. Build with variables, never with fixed values.
4. **Direct and physical.** Things follow the finger, keep its speed when it lifts, and can be caught mid-flight.
   Every touch answers at once (press state, haptic). Nothing depends on hover, a right click or a double tap.
5. **Calm and honest.** Say what happened in plain words, in place. Never block the screen with a browser dialog,
   never leave a spinner running, and never lose what the owner typed.

## 2. Foundations

### 2.1 Layout and spacing

| Token | Value | Use |
|---|---|---|
| gutter | 16 px | left and right margin of every screen and card |
| top | 8 px | status bar to the first header row |
| spacing steps | 4, 8, 12, 16, 20, 28 px | gaps between and inside blocks; nothing in between |
| navRow, touchMin | 44 px | header row, icon buttons, the smallest touch target in both directions |
| listRow | 56 px | app list row minimum height |
| settingsRow, menuRow | 52 px | Settings rows and menu rows (denser on purpose, as in iOS Settings) |
| field | 40 px | search fields and text inputs (the touch box stays 44) |
| tabBar | 60 px | bottom tab bar |

Screens are 450 CSS px wide at the default display size and 360 px at Large (804 and 1005 px tall). Apps can rotate.
Never set a width wider than 360 px, and test both widths.

### 2.2 Type

Geist and Geist Mono, both from `/theme/fonts.css`, through `var(--font)` and `var(--font-mono)`. No other fonts and
no remote fonts.

| Style | Size / weight | Use |
|---|---|---|
| Large title | 32 / 700 (Settings: 32 / 600) | the first line of a top-level screen; it collapses into the nav row on scroll |
| Title | 22 / 700 | sheet titles, the main heading of a detail screen |
| Headline | 17 / 600 | nav row title, emphasised row text |
| Body | 16 / 400 | app list rows, paragraphs |
| Row (Settings), subhead | 15 / 400 | Settings rows, secondary lines in apps |
| Footnote | 13 / 400 | details under a row, help text |
| Caption | 12 / 400 | timestamps and values (Geist Mono) |
| Section header | 11.5 / 500 | above a card group, Geist Mono, the theme's `--label-transform` and `--label-tracking` |
| Tab label | 11 / 500 | under tab bar icons |

Those nine sizes are the scale (`type.allowedPx`). A size outside it needs a reason in a comment the validator reads:
`/* design: ok: clock face */`. Clock faces, keypad digits and hero numbers are the usual reasons. Numbers use tabular
figures. Paths, timestamps, sizes and values use the mono family. Text colours are `--text` and the `--text-dim` steps,
nothing else. Bold text is the theme's job (`html[data-bold="1"]`), so don't add your own.

### 2.3 Colour

Every colour comes from the theme. The owner switches themes and accents at runtime and light themes must work, so
never assume dark.

| Role | Variables |
|---|---|
| Layers, back to front | `--bg`, `--card` (grouped lists), `--surface` (rows, inputs), `--surface-2` (sheets, popups, chips), `--surface-3` (pressed, nested) |
| Lines | `--border` (between rows inside a card), `--border-2` (around a card or sheet) |
| Text | `--text`; `--text-dim` (secondary), `-2` (icons, small labels), `-3` to `-5` (mono captions); `--text-label` (section headers) |
| Action | `--accent`, with `--accent-text` for text on it |
| State | `--danger` (destructive, errors), `--ok` (success) |
| Depth | `--scrim` (behind menus and sheets), `--shadow-pop`, `--shadow-card` |

Contrast the themes guarantee, and that anything you draw on them must keep:

| Foreground | On | Minimum |
|---|---|---|
| `--text` | `--bg`, `--card`, `--surface`, `--surface-2` | 7 : 1 |
| `--text-dim`, `-2`, `--text-label`, `--danger`, `--ok` | `--bg`, `--card`, `--surface` | 4.5 : 1 |
| `--accent-text` | `--accent` | 4.5 : 1 |
| `--accent` (as a glyph or outline) | `--bg`, `--card` | 3 : 1 |
| Any text over an image or wallpaper | the worst pixel under it | 4.5 : 1; secondary lines and text of 24 px or more 3 : 1 |

Over images, get contrast the way iOS and Android do: a text colour chosen from the pixels under the text plus a
tight glyph shadow, as the lock screen and widgets do. Don't use a solid plate behind the text. Increase contrast
(`html[data-contrast="1"]`) pulls the dim steps toward `--text` in every theme, so it works for free when you use
the variables.

Full-bleed exceptions, each a deliberate surface with its own colours: the Camera viewfinder, the photo and video
viewers (black) and Weather's sky. Their headers, sheets and lists still use the theme. Mark the literal
colours in their CSS `/* design: full-bleed */` so the validator knows they're intended.

### 2.4 Shape

Radii come from the theme: `--radius-sm` (12 in Graphite), `--radius` (16), `--radius-md` (22), `--radius-card`
(26), `--radius-lg` (30), `--radius-pill` for capsules and `--radius-round` for circles. Themes reshape everything
through them (Bloomberg is almost square), so never write a px radius. Borders are 1 px.

### 2.5 Depth and materials

Order on screen, bottom to top: the page, cards, sheets and popups (with `--scrim` behind them), toasts, then the
system's own layers (banners, the shade, the lock screen). An app draws no blur or glass of its own: Liquid Glass
belongs to the shell (home, dock, shade, widgets, lock screen) and follows the owner's glass setting.

### 2.6 Iconography

- **App icon:** a square PNG, full bleed, 256 px or more (`manifest.icon`). The shell clips it to the owner's icon
  shape. Also ship `iconMono`: a white symbol on transparent, so the themed and tinted icon styles work.
- **The icon grid:** the plate fills the whole square, and the artwork on it is centred: within 4% of the icon across
  (15% down for colour icons, since a header band like Calendar's pushes the content below it; 6% for the mono
  glyph). A glyph on a plate is 44 to 52% of the icon (`theme/icons/make-phone-icon.py` uses 48%). Never draw a
  smaller rounded tile inside the plate: the shell's mask makes that an icon inside an icon. Generate icons with a
  script next to them (`make-icons.py`) and compute positions from the centre (512 on a 1024 canvas), not from a corner.
- **Icons inside an app:** 24 px (26 in the tab bar, 52 in an empty state), drawn in `currentColor`. New work uses a
  generated raster image as a CSS mask (`-webkit-mask: var(--g) center / contain no-repeat; background: currentColor`;
  see `apps/messages/style.css` and its `make-icons.py`). Never SVG. Older first-party apps still have inline SVG
  icons; the validator accepts those (known.json) and nothing new.
- One stroke weight and one corner style across an app's icons, and a symbol people already know (a pencil for
  compose, a trash can for delete).

### 2.7 Motion

| What | Value |
|---|---|
| Small state changes (a toggle, a highlight) | 180 ms, `cubic-bezier(.2, .8, .2, 1)` (`--pk-fast`, `--pk-ease`) |
| Sheets and pushes in apps | 280 ms, same curve (`--pk-med`) |
| Press feedback | buttons scale to 0.95 in 140 ms; rows tint 6 to 7 %; text buttons drop to 55 % opacity |
| Long press | about 480 ms, with a haptic |
| Reduce motion | no zooms or slides: 150 ms cross fades. Finger-driven moves keep their physics (iOS does the same) |

The shell's gesture-driven motion uses springs (stiffness k, damping c, unit mass), measured in the ui lane's audit:

| Motion | k, c | Comes to rest |
|---|---|---|
| Home page swipe | 640, 50 (critically damped) | 330 to 390 ms |
| Folder open / close | 420, 36 / 520, 46 | 250 / 290 ms |
| Pull-down shade | 520, 40 | 290 ms |
| Settings sheet | 290, 31 | 405 ms |
| Settings push | 230, 29 | 585 ms |
| Lock screen swipe | 400, 38 | 340 to 420 ms |

Rules: animate only transform and opacity. A move driven by a finger follows it 1:1, keeps its speed when the finger
lifts, and lands with no visible overshoot. Any motion can be caught mid-flight, and it restarts from where it's drawn,
not from where it was headed. Nothing moves by itself to get attention.

### 2.8 Haptics

`PK.haptic(name)` in apps, `/api/haptic` elsewhere. Use `click` on toggles, tab changes and picks, `press` on a long
press, `success` after a completed action, and `warning` before a destructive confirm. One haptic per action, never
on scroll, and the owner's Haptics settings decide how strong.

### 2.9 Writing

- Sentence case everywhere ("Recently deleted", "Edit home screen"), except proper names.
- Buttons are verbs that say what happens ("Delete 3 photos", not "OK"). Destructive ones are red and named.
- Errors say what happened and what to do next, in place: "Couldn't load. Try again." Never show a raw error or a
  status code.
- Short and specific. No exclamation marks, no jokes in errors, no em dashes.
- Empty states say what goes there and offer the one action that fills it.

## 3. Accessibility

Built in when you use the variables and the kit, and checked by the validator:

- **Contrast:** section 2.3. The rendered check measures every text run on its real background in a dark and a light
  theme.
- **Touch:** 44 x 44 px for anything tappable, in both directions. A small glyph gets a padded hit box.
- **Increase contrast and Bold text:** the theme handles both (`html[data-contrast]`, `html[data-bold]`). Don't
  hard-code greys or weights that bypass them.
- **Reduce motion:** the kit and the shell read `appearance.reduceMotion`. Your own animations must check
  `matchMedia("(prefers-reduced-motion: reduce)")` or the kit's flag and use the cross fade instead.
- **Display size:** layouts reflow from 450 to 360 px with nothing clipped or overlapping.
- **Labels:** an icon-only button has an `aria-label`. The agents' screen reader (`/api/ui-text`) and phone use
  depend on it.

## 4. Components

Use these; they're in `theme/app-kit.css` and `app-kit.js` for apps, and in the shell's own files for Settings and
system sheets. The validator flags a hand-built copy only through its symptoms (sizes, colours, contrast), so it's on
you to reach for the real one.

| Component | When | App kit | Shell (Settings, sheets) |
|---|---|---|---|
| Nav row | every screen; Back on the left, at most 2 icons + 1 text button on the right | `.pk-nav`, `.pk-back`, `.pk-ib`, `.pk-tb` | settings.js `makePage` |
| Large title | top-level screens; collapses into the nav row on scroll | `.pk-title`, `PK.collapse` | `.st-title` |
| Search field | screens that list things, under the title | `.pk-search` | Settings search |
| Grouped list | rows in cards under a section header | `.pk-section-h`, `.pk-group` > `.pk-row` (`.pk-label`, `.pk-detail`, `.pk-value`, `.pk-chev`) | `group`, `row`, `cards` |
| Buttons | secondary, primary (one per screen), destructive, full width | `.pk-btn`, `.pk-primary`, `.pk-danger`, `.pk-block` | `btn` |
| Switch | on or off, takes effect at once (no Save button) | `input.pk-switch` (51 x 31) | `toggle` |
| Segmented control | up to 4 short options, or modes of one screen | `.pk-seg` | `segmented()`, `.seg` |
| Value row + choice sheet | more than 4 options, or long labels: the row shows the value, a tap opens rows with a check | `PK.actions` with `value` | `choice.js` `choiceRow`, `choiceSheet` |
| Bottom sheet | secondary tasks: settings, add, details, share; a grabber, closes on swipe down, backdrop or Back | `PK.sheet` | Settings sheets |
| Action sheet / menu | a list of choices or a long-press menu: 52 px rows, icon on the right, destructive in red | `PK.actions` | the app icon menu |
| Confirm | before something that can't be undone | `PK.confirm(text, {danger: true})` | `confirm` sheets |
| Ask for text | rename, a new name | `PK.prompt` | |
| Toast | short confirmation, 2.4 s; with Undo, 5 s | `PK.toast(text, {action})` | `toast` |
| Tab bar | an app's 2 to 5 top-level sections, icon over label | `.pk-tabbar`, `PK.tabs` | |
| Empty state | nothing to show yet: icon, title, one line, at most one primary button | `.pk-empty` | |
| Loading | skeleton rows shaped like the content, or a small spinner; never a blank screen | `.pk-skel`, `.pk-spin` | |
| Badge | a count on a tab or icon | `.pk-badge` | |
| Floating button | only where iOS or Android has one | `.pk-fab` | |
| Confirm it's you | before showing secrets or doing something sensitive (fingerprint, then passcode) | `/api/auth/confirm` (docs/SECURITY.md) | `confirmsheet` |

Things not to use: `alert`, `confirm` and `prompt` (they freeze the home screen's view), a bare `<select>`, a grid of
pill buttons for one choice, text-only tabs, a floating tab pill, hover menus, and custom scrollbars.

## 5. Patterns

- **Navigation:** tabs for top-level sections. Going deeper pushes a screen from the right, with a back button that
  names where it returns to. Secondary tasks open a sheet. Back (the button, the left-edge swipe or the system's Back)
  always undoes exactly one step, and closes the app at the top. `window.phoneBack` returns true when it handled Back.
- **Picking a value:** the segmented control, value row and choice sheet rules in section 4. A choice that needs a
  whole page (themes, wallpapers) is a value row that pushes that page.
- **Destructive actions:** prefer Undo (do it, then show a toast with Undo for 5 s). Confirm first only when undo
  is impossible, and name what's lost ("Delete 12 photos? They stay in Recently deleted for 30 days.").
- **Errors and offline:** inline, next to what failed, with Try again. What loaded before stays on screen. Every
  call has a timeout (`PK.api` uses 15 s).
- **Loading:** the first paint is the background plus the header within 100 ms. Data fills in after, using skeletons.
- **Selection:** a long press enters a selection mode with a count in the nav row and the actions in a bottom bar.
  Back leaves the mode before it leaves the screen.
- **Forms and the keyboard:** a field never takes focus by itself. Keep fields near the top or scroll them into view
  on focus. Changes save as they happen; there's no Save button for settings.
- **Live data:** `EventSource("/api/events")` survives a server restart (reload state on `open`) and the app
  refreshes on `visibilitychange` after being frozen in the background.
- **Sensitive things:** passwords, messages and anything the owner would mind others seeing go behind "Confirm it's
  you". Locked-screen behaviour is the system's (docs/SECURITY.md); an app never shows private content while the
  phone is locked.

## 6. Apps

### 6.1 Kinds

| Kind | What | Manifest |
|---|---|---|
| Web app (the default) | `apps/<id>/` with `index.html`, runs full screen in the shell | `name`, `icon`, `iconMono`, `color`, `description` |
| Chromium web app | a site in its own window (Gmail, X) | `type: "webapp"`, `url` (https), `browser`, `appKey`, `themeColor` |
| Native app | GTK, libadwaita or Qt | `exec`, `class`, `iconName` (docs/APPS.md "Native apps") |

### 6.2 A web app, start to finish

1. Copy the closest first-party app built on the kit (Reminders or Calendar for lists, Calculator for a single
   screen) to `apps/<id>/`. Edit `manifest.json`.
2. The head links `/theme/fonts.css`, `/theme/theme.css`, `/theme/app-kit.css` and `/theme/app-kit.js`, and has a
   viewport meta. `<html class="pk">` gives the full-screen, no-rubber-band base.
3. Build the screen from section 4. Your own CSS uses theme variables and the type scale; put any literal values in
   your own `--variables` at the top.
4. Handle the states: loading (skeleton), empty, error with Try again, offline, a very long name, 0 and 1000 items,
   the 360 px width, and a light theme.
5. Back works at every level. Sheets and pushes registered through the kit handle it.
6. Run the validator (section 9). Fix every error; read every warning.
7. Look at it on the phone (docs/RECIPES.md: the screenshot recipe), in the owner's theme and in a light one.

### 6.3 Budgets

First paint within 100 ms. An interaction answers within 100 ms (a press state at once, and a skeleton if data takes
longer). Lists over about 200 rows render in windows. Images use the server's thumbnails and `loading="lazy"`. No
network unless the app is about the network. Data lives under `~/.local/share/phone/<id>/` or in the app's own API
module (docs/APPS.md "Storing data").

### 6.4 Done means

- The validator passes (0 errors) at 360 and 450 px, in a dark and a light theme.
- Nothing behind the app shows while opening, scrolling to both ends, rotating, or opening and closing a sheet.
- The status bar colour matches the top of the app.
- Title, header buttons and tab bar sit where Files has them.
- Back works at every level and closes the app at the top.
- It's been checked in a screenshot on the phone.

## 7. Widgets

Home widgets sit in the Apps grid, on any page, as blocks of icon cells. The size standard, the manifest
fields, the page contract and what app-check enforces are in docs/WIDGETS.md. The built-in types are weather, clock
and battery (small and medium each, `BUILTIN_SIZES` in shell/ui/widgetsize.js); apps add their own (docs/APPS.md).

### 7.1 What every widget does

- **Glanceable.** One fact you can read at arm's length (the temperature and its range, the time, the charge),
  plus at most two secondary lines. No scrolling, no inputs.
- **Legible over any wallpaper.** With Liquid Glass on, the card is frosted with a per-card `--surface` tint
  (`--hw-tint`, labels.js `plateTint`). The tint rises until the main text reaches 4.5 : 1 and the secondary lines
  (the text at 74 %) reach 3 : 1. Set it on wallpaper, theme and layout changes, never per frame.
  `node shell/test/labels.test.mjs` checks it.
  The weather widget has no card at all (Pixel's At a glance): its lines are fitted to the wallpaper the
  way the lock screen's clock is (lockglass.js `solveLock`: light or dark ink by the worst pixel, the least soft
  shadow reaching 4.5 : 1, 3 : 1 for the large date), and where that can't, the lock's dim veil fades from the top of
  the screen past the widget. A new widget without a card does the same; never a solid plate behind the text.
- **Sized by the grid.** small covers 2 by 2 icon cells, medium 4 by 2, large 4 by 4, gaps included. The card fills its
  block exactly; its content fits every size it declares and never scrolls or spills (docs/WIDGETS.md).
- **Cheap.** Data comes from a local route (`/api/device/weather`, battery, the clock). It refreshes at most every
  10 minutes while the screen is on and never while it's off. Nothing animates except a value changing.
- **Honest.** No data means a dim placeholder line ("No weather yet"), never stale numbers shown as fresh.
- **Belongs to an app, and a tap opens it.** Every widget names the app it belongs to and a tap target, as on iOS and
  Android: the `POST /api/navigate` body a tap sends, `{view:"app", app, link?}` or `{view:"settings", section}`.
  The weather widget opens Weather at the place it shows (`link:"place=here"`, or `place=<id>` for a saved place; the
  app gets it as `location.hash`, or a `phone-link` message when it's already open), the clock opens Clock, the
  battery opens Settings > Battery. They're listed in `widgets.registry` in docs/design/tokens.json, and design-lint
  fails a widget without one (`widget-tap`). A long press enters home edit mode, where widgets are added and removed.
- **On the lock screen** the same rule holds for the lines that stand for an app: the weather line opens Weather,
  the charging line opens Settings > Battery, the music card's body opens its player. A tap there asks for the
  unlock first, then opens (`openWhenUnlocked` in lock.js). The clock and the date open nothing (`widgets.lock`).

### 7.2 Adding a widget type

A new type touches the shell, so it's the ui lane's area. Coordinate first.

1. Add the type to `WIDGET_TYPES` in shell/appearance.mjs. `widgetsOk` keeps validating the layout (at most two, no
   duplicate types, both small when there are two).
2. Add a renderer in shell/ui/app.js next to `ensureWeather`, one for each size, using the card's existing classes
   so the glass, the tint and the text size come for free.
3. Use a data route in the owning module, read-only, with no network and cached.
4. Add a harness state for both sizes at both widths, and extend labels.test.mjs if the card has new text lines.
5. Add it to `widgets.types` in docs/design/tokens.json and to the Widgets sheet in edit mode.
6. Give it an owning app and a tap target in `widgets.registry` (tokens.json); the renderer sends that body on a tap.

## 8. Themes

A theme is one CSS file in `theme/themes/<id>.css` plus an entry in `theme/themes/index.json` (docs/THEMES.md "Make
a theme").

- **First line:** `/* name: Dusk, mode: dark|light, accent: #rrggbb */`. The mode must match the background.
- **Variables:** all 39 in `color.required` (tokens.json). Also the three depth variables `--shadow-pop`,
  `--shadow-card` and `--scrim`, or the shell falls back to dark ones.
- **Contrast:** the table in section 2.3. The validator computes every pair; `--text` and `--accent-text` failing is
  an error, the others a warning.
- **index.json:** the same `bg`, `accent`, `surface`, `text` and `mode` as the file, and a full 16-colour `terminal`
  palette.
- **Shape and type** are part of a theme too (radii, `--label-transform`, `--label-tracking`), so a theme can be
  square and uppercase like Bloomberg. Keep `--font` on the Geist stack unless the theme is about type.
- **Wallpaper:** under 500 KB, in `theme/wallpapers/`. The home and lock screens fit their own text to it, so no
  plates are needed.
- **Check it:** `node tools/design-lint/lint.mjs theme theme/themes/<id>.css`, then apply it
  (`POST /api/appearance {"theme": "<id>"}`) and look at the home screen, Settings and one app on the phone.

## 9. The validator: tools/design-lint

On the Mac (port/), from the repo. On the phone, agents read this section and check the same rules by hand
(the tool needs the Mac's WebKit).

```sh
node tools/design-lint/lint.mjs                         # every app and theme in phone-seed, static checks
node tools/design-lint/lint.mjs app phone-seed/apps/<id>  # one app folder (a new app: start here)
node tools/design-lint/lint.mjs theme phone-seed/theme/themes/<id>.css
node tools/design-lint/lint.mjs --render <id>...       # also render in headless WebKit: 360 and 450 px, dark and light
```

Exit 0 means no errors; warnings are printed. `--json` gives the findings as data, and `--all` also lists the
accepted ones. A run with `--render` is a heavy job: run it alone, not next to a build.

| Check | Level | What |
|---|---|---|
| manifest, manifest-name, -description, -color, -url | error / warn | the manifest is valid and complete for its kind |
| icon, icon-mono | error / warn | a square raster icon of 256 px or more, and a mono version |
| icon-center, icon-mono-center, icon-nested | error | the icon grid: artwork centred, no tile inside the plate (stock icons too) |
| widget-tap | error | every widget type (tokens.json widgets.registry) and every widget an app manifest declares has an `app` and a `tap` navigate body |
| index, viewport, theme-css, fonts-css | error / warn | a page with a viewport that follows the theme |
| app-kit, theme-color, body-scroll | warn | the kit is used, or its jobs are done by hand |
| remote | error | nothing loads from the network |
| dialog | error | no `alert`, `confirm` or `prompt` |
| svg | error | no SVG icons |
| color-literal, font-family, font-size, fixed-width, case | warn | theme variables, the type scale, no fixed widths, sentence case |
| theme-header, theme-vars, theme-contrast, theme-mode, theme-index, theme-terminal | error / warn | section 8 |
| r-errors, r-opaque, r-overflow, r-contrast | error | rendered: no page errors, an opaque page, nothing past the edge, text contrast |
| r-touch, r-font, r-type, r-theme-color | warn | rendered: 44 px targets, Geist, the type scale, status bar colour |

`tools/design-lint/known.json` accepts findings in first-party apps written before this system (today: inline SVG
icons in nine apps), by app and check. A new app has no entry and must be clean. Fixing an old app removes its line.

## 10. Where older docs differ (this file wins)

| Subject | Older text | Here | Why |
|---|---|---|---|
| Icons inside apps | APP-DESIGN.md: inline SVG line icons | raster masks, never SVG | the owner's rule for all new work; the newer apps (Messages, Calendar, Reminders) already do this |
| Large title weight | APP-DESIGN.md: 32 / 700 everywhere | apps 32 / 700, Settings 32 / 600 | what ships (ui lane's consistency pass) |
| Radii | THEMES.md "Design scale": md 20, card 24, lg 28 | the theme's variables (Graphite md 22, card 26, lg 30) | the files changed after that text; use the variables |
| Motion | APP-DESIGN.md: 180 and 280 ms | the same for app transitions, plus the shell's springs | the springs were measured in #48 |

APP-DESIGN.md, THEMES.md and the docs index in AGENTS.md get a pointer to this file after the 2026-11-07 push freeze
lifts (those files are frozen in the push batch until then).
