# App design standard

The rules every app on this phone follows, so they look and behave like one system. Written 2026-10-29 at the
owner's request ("figure out some sort of design standard/specs for the native linux apps on this device and
update them all accordingly for consistency ... make sure they run stable/fullscreen (no wallpaper showing)").

Code: `theme/app-kit.css` and `theme/app-kit.js` (built-in web apps), `shell/appearance.mjs` (`gtk4Css`, GTK and
libadwaita apps), `config/chromium-webapp/` (web apps such as Gmail). How to build an app at all: docs/APPS.md.

The model is iOS and current Android, not the desktop: one full screen app at a time, a large title at the top,
a tab bar at the bottom for the app's main sections, sheets that slide up for anything secondary, and the
left-edge swipe for Back.

## 1. Full screen, always

- The app fills everything between the status bar and the home pill. Nothing behind it may show: no wallpaper,
  no home screen, no transparent gaps while loading, scrolling or rotating.
- `html` and `body` have `background: var(--bg)` (the kit's `.pk` class does it), `height: 100%`,
  `overflow: hidden` and `overscroll-behavior: none`. Scrolling happens inside a scroller (`.pk-scroll`), never on
  the body, so a rubber band never uncovers what is underneath.
- The status bar takes the app's colour: a `<meta name="theme-color">` that matches the top of the app.
  `app-kit.js` sets it from the page background; an app with a different top colour (Camera and Photos'
  viewer black, Weather's sky) sets it itself and keeps it current.
- The first paint is the app's background colour plus its header within 100 ms. Data arrives after (skeleton
  rows or `.pk-spin`), never a white or empty frame.
- Native windows: Hyprland's layout is monocle, so every native window is already full screen
  (docs/APPS.md "Native apps"). Dialogs float centered.

## 2. Layout

| Token | Value | Use |
|---|---|---|
| `--pk-gutter` | 16 px | left and right margin of every screen |
| `--pk-top` | 8 px | space from the status bar to the first header row |
| `--pk-row` | 44 px | header row height, icon buttons, the minimum touch target |
| `--pk-tabbar` | 60 px | bottom tab bar |
| `--pk-list-row` | 56 px | list row minimum height |
| `--pk-field` | 40 px | search fields and text inputs |

Screen width is 450 CSS px at the default display size and 360 at "Large". Never use a fixed width; check both.

## 3. Type

Geist from `/theme/fonts.css`, sizes from the kit: large title 32/700, title 22/700, headline 17/600, body 16,
subhead 15, footnote 13, caption 11 (tab labels). Text colours are `--text` and `--text-dim`, nothing else.
Sentence case everywhere ("Recently deleted", not "Recently Deleted"), except proper names.

## 4. Structure of a screen

```
status bar                      (the shell's, coloured by theme-color)
[‹ Back]        [icon] [icon]   .pk-nav      44 px; actions on the right, at most 2 icons + 1 text button
Large title                     .pk-title    32 px, collapses into the nav row while scrolled (PK.collapse)
[ Search ]                      .pk-search   only on screens that list things
.... content ....               .pk-scroll
[tab] [tab] [tab] [tab]         .pk-tabbar   only for an app's 2 to 5 top level sections
home pill                       (the shell's)
```

- **Top level sections** use the bottom tab bar (`.pk-tabbar`, icon over label, accent when selected). Not floating
  pills, not text-only tabs, not a segmented control. The app remembers the last tab (`PK.tabs`).
- **Modes inside one screen** (Photos' Years/Months/Days, a filter) use the segmented control (`.pk-seg`) under
  the title.
- **Going deeper** (a folder, a contact, a note) pushes a screen from the right (`PK.push`) with a back button
  that names the screen it returns to (`.pk-back`). Back, the button and the left-edge swipe all pop it.
- **Secondary tasks** (settings, add, share, sort, details) open a bottom sheet (`PK.sheet`) with a grabber; it
  closes on swipe down, backdrop tap or Back. Choices are an action sheet (`PK.actions`), destructive confirms
  are `PK.confirm(..., {danger: true})`.
- **The main action** is a header icon on the right (compose, add). A floating button (`.pk-fab`) only where
  iOS or Android would have one (Notes' new note is a header icon, Phone's call button sits on the keypad).
- **Settings for an app** live in a sheet from a gear or "..." icon in its header, not in the phone's
  Settings app.

## 5. Components (all in app-kit.css)

| Need | Class or call |
|---|---|
| list in cards | `.pk-section-h` + `.pk-group` > `.pk-row` (`.pk-main` > `.pk-label` + `.pk-detail`, `.pk-value`, `.pk-chev`) |
| buttons | `.pk-btn` (secondary), `.pk-btn.pk-primary`, `.pk-btn.pk-danger`, `.pk-block`; header text button `.pk-tb`; icon button `.pk-ib` |
| toggle | `<input type="checkbox" class="pk-switch">` |
| empty state | `.pk-empty` with an icon, `<b>` title, one line of help and at most one `.pk-btn.pk-primary` |
| loading | `.pk-spin`, or `.pk-skel` blocks shaped like the content |
| short confirmation | `PK.toast("Saved")` (2.4 s, above the tab bar); with a button: `PK.toast("Deleted", {action: {label: "Undo", run}})` (5 s) |
| menu of choices | `PK.actions(title, [{label, run, danger, icon, value, detail}])`; rows with an icon or value read as a menu |
| ask for text | `await PK.prompt("Rename", {value, placeholder, ok})` -> string or null |
| sheet over high layers | `PK.sheet({..., zIndex})` (sheets over a full-bleed canvas) |
| one large title over several tab scrollers | `const c = PK.collapse(header, [scrollA, scrollB]); c.sync()` after a tab switch |
| screen with its own Back | `PK.push(node, {onBack: () => true while it handled Back itself, e.g. ended a selection})` |
| haptic tick | `PK.haptic("click")` on toggles, tab changes, long press and destructive actions |
| server call | `PK.api("/api/...", {body})` (15 s timeout, throws Error with a readable message) |

Icons inside apps are inline SVG line icons, 24 px, `stroke-width: 1.8`, `currentColor` (the kit's `.pk-i`).
App icons on the home screen are raster images (docs/ICONS.md); third-party apps keep their own.

### Picking a value (Settings and the shell, 2026-11-06)

- Up to four short options: a segmented control under the row's label (`segmented()` in settings.js, `.seg`).
- More options, or long labels: a value row (label, current value in the dim mono style, chevron) that opens the choice
  sheet: the options as rows with a checkmark on the current one; a tap picks and closes (`shell/ui/choice.js`
  `choiceRow`, `choiceSheet`; in an app, `PK.actions` with values). Not a grid of pill buttons, not a bare `<select>`.
- A choice that needs a whole page (themes, wallpapers) is a value row that pushes that page.
- Menus (a long press, a More button) use one look: 52 px rows with 16 px text and a line between, the icon on the
  right when there is one, destructive actions red.
- Settings rows are denser than app list rows on purpose: 52 px minimum with 15 px labels (iOS Settings is also tighter
  than app lists); its large titles are 32/600.

## 6. Colour

Theme variables only (`--bg`, `--surface`, `--surface-2`, `--text`, `--text-dim`, `--accent`, `--accent-text`,
`--danger`, `--ok`, `--border`); the owner switches themes and accents at runtime. Light themes must work, so
never assume dark. Exceptions, each a deliberate full-bleed surface: the Camera, the photo and video viewers
(black), Weather's sky. Their headers and sheets still use the kit.

## 7. Touch and motion

- Every tappable thing is at least 44 x 44 px and gives press feedback (the kit dims it). No hover, no right
  click, no double click as the only way to do something.
- Long press (about 480 ms, with a haptic) opens a context action sheet where iOS or Android has one.
- Text fields never take focus by themselves on open; the keyboard comes up when the owner taps a field
  (phone-osk enforces it for every app since 2026-10-29, docs/KEYBOARD.md). Put fields near the top or scroll
  them into view on focus.
- Motion: 180 ms for small changes, 280 ms for sheets and pushes, `--pk-ease`; respect reduce motion (the kit
  does).
- The app follows rotation when the owner allows it: layouts must reflow, not assume portrait.

## 8. Stability

- Never use `alert`, `confirm` or `prompt`: they freeze the home screen's view. The kit replaces `alert` with
  a toast; use `PK.confirm` and sheets.
- Every network or API call has a timeout and an inline error with a retry ("Couldn't load. Try again"), not
  a blank screen or a stuck spinner. Offline first: what was loaded before still shows.
- Live data via `EventSource("/api/events")` must survive a server restart (EventSource reconnects; reload
  state on `open`).
- Long lists (more than about 200 rows or tiles) render in windows or pages; images use the server's
  thumbnails and `loading="lazy"`.
- An app must cope with being frozen in the background (memd) and thawed: refresh on `visibilitychange`.
- `window.phoneBack` returns true when it handled Back (closed a sheet, popped a screen, left a mode), false
  to let the shell close the app. With the kit, register handlers with `PK.onBack`; sheets and pushes do it.

## 9. Native apps (GTK, libadwaita, Qt)

- **Colours follow the phone theme.** `shell/appearance.mjs` writes `~/.config/gtk-4.0/gtk.css` (between
  `/* phone theme: begin */` and `end`) on every theme or accent change: libadwaita's window, view, header bar,
  card, popover, dialog and accent colours become the theme's `--bg`, `--surface`, `--text` and `--accent`, so a
  GTK app's header matches the status bar above it. Apps read it at start; open ones change at their next launch.
- **No window buttons.** `org.gnome.desktop.wm.preferences button-layout` is `''` (set by appearance.mjs): apps
  close from the switcher or the home gesture, like every other app, so the desktop close button is gone.
- **Dark or light** follows the theme (`color-scheme`, `gtk-3.0/settings.ini`).
- **Keyboard** only on a tap (phone-osk rule above), so a type-to-search app like GNOME Software no longer
  opens with the keyboard over half the screen.
- Prefer adaptive libadwaita apps (apps.gnome.org). A desktop-only app that does not fit 450 px is not a
  default app.

## 10. Web apps (Gmail, YouTube, X ...)

They open in their own Chromium window with no browser bars, and the status bar takes the page's colour
(docs/BROWSER.md). Site-specific fixes live in the extension as content scripts (`config/chromium-webapp/`,
listed in its `manifest.json`): `gmail.js` hides Gmail's "Gmail is better on the app" banner. Icons are the
service's own current icon at 512 px (Gmail: Google's 2020 M from gstatic).

## 11. Checklist before calling an app done

1. Opens full screen with no wallpaper or home screen visible at any moment (open, scroll to both ends, rotate,
   open and close a sheet).
2. Status bar colour matches the top of the app, in a dark and a light theme.
3. Title, header buttons and tab bar sit where every other app has them (compare with Files).
4. Back works at every level, and closes the app at the top.
5. No `alert`/`confirm`/`prompt`; errors show inline.
6. Looks right at 450 and 360 px wide (Settings > Display size).
7. Screenshot checked on the phone (`grim`), not only in the Mac harness.

## Status per app (2026-10-29, checked on the phone at 450 px in the owner's dark theme and in Paper)

| App | Kit | Notes |
|---|---|---|
| Files | done | reference layout: large title, search, icon tab bar, pushed folders |
| Photos | done | viewer and editor stay black and full bleed |
| Screenshots | retired | Photos took it over (owner 2026-10-29); the power + volume thumbnail opens Photos' editor |
| Clock | done | icon tab bar replaced the floating pills; editor and settings are sheets |
| Phone | done | five-tab icon bar with the missed-call badge; Keypad has no large title on purpose |
| Notes | done | compose in the header; folder, list and note screens switch without the slide |
| Share | done | device list is a sheet; send bar solid |
| Camera, Weather | done | full-bleed surfaces kept; settings and places list use the kit (Maps is now the Google Maps web app) |
| Agents | done | header matches the kit; body font set in agents/app.css because its styles come from the shell |
| GTK apps (Software, Image Viewer, Document Viewer) | done | theme colours, no close button, no keyboard on open |
| Gmail | done | banner hidden, current icon |
| Player | done | native GTK4 + libmpv; video black and immersive, audio and library screens in theme colours, bottom tabs, sheets (2026-10-29) |

Not checked yet: the 360 px display size for every app. The 1 px wallpaper line under the status
bar is fixed in `appBar` (shell/ui/app.js).
