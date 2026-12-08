# Themes

Verified against `shell/appearance.mjs`, `theme/themes/*.css`, `theme/themes/index.json`,
`shell/ui/style.css`, `shell/ui/harmony.js`, `shell/ui/customize.js`.

A personal tweak to one part of the screens (the status bar clock's colour, bigger app labels) is not a theme: make it a
mod (docs/MODS.md), which loads after the theme and uses these variables.

## Files

| Path | Role |
|---|---|
| `theme/themes/<id>.css` | One theme: a single `:root { ... }` block of CSS variables |
| `theme/themes/index.json` | The theme list the server and Settings read, including the terminal palette |
| `theme/theme.css` | The ACTIVE theme. The server overwrites it from `themes/<id>.css` when a theme is applied, then appends the scale block. Do not edit by hand |
| `theme/fonts.css`, `theme/fonts/` | Geist and Geist Mono, kept apart because `theme.css` gets replaced |
| `theme/agents/<id>.svg` | Agent logos (`fill="currentColor"`) |

Shipped themes (plus the "From wallpaper" card, see below): graphite, bloomberg, midnight, ember, synthwave, forest, oled, tron (dark) and
paper (light), then 23 Omarchy palettes (see `theme/themes/OMARCHY.md`). Entries in `index.json`
with `"group": "Omarchy"` get a section header and a wrapping grid in Settings.

## Applying

```sh
curl -s -X POST $PHONE_API/api/appearance -H 'content-type: application/json' -d '{"theme":"paper"}'
```

Applying a theme (`applyTheme`): copies `themes/<id>.css` over `theme.css`; saves the id in
`~/.local/share/phone/settings.json`; appends the scale block (below); writes the foot terminal
colors and font size; sets the Hyprland background color from the theme's `bg`
(`hyprctl eval "hl.config({ misc = { background_color = 0x... } })"`); sets the GTK color scheme
to `prefer-dark` or `default` from the theme's mode (GTK4 and libadwaita), and the same choice as
`gtk-application-prefer-dark-theme=1` or `0` in `~/.config/gtk-3.0/settings.ini` for GTK3 apps, which ignore
the color scheme and pick the file up at their next start. The id must match `[\w-]+` and the css file
must exist. A new theme resets any custom accent unless `accent` is sent in the same request.

The home page hot-swaps `theme.css` when it changes. Apps pick it up on their next load.

## Other appearance settings (not per theme)

`POST /api/appearance` accepts, together or alone:

| Key | Values | Effect |
|---|---|---|
| `theme` | an id from `index.json` | as above |
| `display` (Settings > Display size) | `small` 2.0, `default` 2.4, `large` 2.7, `larger` 3.0, `largest` 3.375 (see "Display size and Text size") | Hyprland monitor scale, rewrites `~/.local/share/phone/display.lua` (outside the repo; `hypr/display.lua` is only the default), runs `hyprctl reload` |
| `text` | `0.9`, `1`, `1.15`, `1.3`, `1.5`, `1.8`, `2` | `--text-scale` in the scale block, GTK `text-scaling-factor`, foot font size (11 x text) |
| `accent` | `#RRGGBB` | `--accent` override in the scale block |
| `iconStyle` | `color` (Original), `tinted`, `dark`, `glass` | `data-icon-style` on `<html>`: the app's own icons, iOS Tinted (accent colour, plates follow the theme), iOS Dark, Glass (docs/ICONS.md "Icon styles"). Old values: `themed` saves `tinted`, `original` saves `color` |
| `iconTone` | `auto`, `light`, `dark` | no longer used (2026-11-18): accepted and ignored, always `auto`; Tinted plates follow the theme |
| `iconShape` | `squircle`, `circle`, `rounded` | `data-icon-shape` on `<html>`: the mask applied to app icons |
| `glass` | `0` to `100` (default 40) | Liquid Glass level for every theme, see below. `0` is the theme exactly as designed |
| `wallpaper` | `null`, `{kind:"image",file,dim,blur}`, `{kind:"color",value}` | custom wallpaper, see below |

`GET /api/appearance` returns `{theme, display, text, accent, iconStyle, iconTone, iconShape, wallpaper, glass, reduceMotion, themes}` (`reduceMotion` only once it was set: `POST {"reduceMotion":true|false}`, the switch in Settings > Appearance).

### Display size and Text size

Two different settings, both on Settings > Appearance > Text and display size, each with one line under it saying
what it does:

- Display size is the compositor scale: everything gets bigger or smaller together (icons, buttons, spacing, text, every
  app, the keyboard keeps its own physical size). Bigger means fewer things fit. Pages see it as a narrower or wider
  screen in CSS px, never as a variable.
- Text size is `--text-scale` (CSS `--t`) and GTK's `text-scaling-factor`: only text grows. Layout units (`--u`), icons
  and touch targets stay; long text wraps, rows grow taller.

| Step | Scale | Logical screen | vs Default |
|---|---|---|---|
| Small | 2.0 | 540 x 1206 | 0.83x |
| Default | 2.4 | 450 x 1005 | 1x |
| Large | 2.7 | 400 x 893.3 | 1.125x |
| Larger | 3.0 | 360 x 804 | 1.25x |
| Largest | 3.375 | 320 x 714.7 | 1.41x |

Since 2026-11-18 (owner: the old steps were uneven and the big ones broke). Each step is about 12% from the one before,
as Android's Display size. Rules for a scale on this 1080 x 2412 panel: a whole 1/120 step (Wayland's fractional-scale
unit, so apps draw sharp) and a whole logical width. Hyprland also wants a whole logical height and otherwise snaps to
the nearest scale that has one (src/output/Monitor.cpp, the "clean divisor" search); 2412 = 36 x 67 leaves only 2.0, 2.25,
2.4, 3.0 and 3.6 in this range, so `hypr/hyprland.lua` sets `debug:disable_scale_checks` and 2.7 and 3.375 get a
fractional height (the bottom row is within 1 px). Steps like 2.64 or 2.88 are not whole 1/120 steps or widths.
Old saved values move once at server start (`displayV: 2` in settings.json): `large` (3.0) becomes `larger`, `larger`
(3.6) becomes `largest` (3.375).

WebKit and Text size: GTK's `text-scaling-factor` (set with Text size) used to reach the shell's WebKit views as a
device scale too, so the pages were narrower than the screen and text was scaled twice (at Largest and 130%, Home was
246 CSS px wide in a 320 px window and the icons overlapped). `shell/phone-shell.py` (and `phone-locker.py`) pin
`gtk-xft-dpi` to 96 for their own views: CSS px = logical px, and `--text-scale` alone sizes the text.

Home icons never touch (owner 2026-11-18): app.js `measure()` fits the icon to the column, at most the Icon size picked
in Settings, so two icon boxes are at least 18% of the icon and 12 px apart (`iconFit`); folders do the same in their
own columns and the App Library's suggestions in theirs (style.css `.lib-sug`). At Largest the 4-column icon is 57 px.

The home window is a floating window the size of the screen (`home-float` in hyprland.lua). It carries its own
`max_size`, because the dialog rule's 94% x 70% cap otherwise kept it small after a Display size change (fixed 2026-11-18).

Testing: `port/tools/harness/run --only scale` shoots home, search, Settings, Text and display size, the Agents and Mods
apps, the shade, the control center and the lock screen at 320 px with 150% text, 400 px with 130%, 450 px with 130% and
360 px with 150%.

#### Rules for pages at every size (scale2, 2026-11-18)

Every surface has to work from Small at 90% to Largest at 200%. What the shell and the apps do for that:

- Sizes: spacing, icons and touch targets in `--u` (shell) or px (apps), text in `--t` (shell) or the kit's `--pk-t-*`
  (apps). Frames grow less than what they hold: status bar 115%, home and dock labels 100%, nav bars 135%, large
  titles 145%, keypad keys 115% (passcode.css `.pc-pad`), quick settings tiles 115%.
- A label wraps to a second line before it is cut: kit list rows (`.pk-row .pk-label`, 2 lines), Settings row titles
  (3 lines), search results (2 lines), shade tiles (2 lines). An ellipsis is for content (a long file or model name).
- Something beside a label gives way, then moves under it: a row value (`.mono-v`), a row button (`.st-row` with a
  trailing `.st-btn` wraps once the title would get under 80 px x text size squared, at most 60%), two buttons in a row
  (`.st-testrow` puts each on its own line when one no longer fits half), Messages' time under a long name, Calendar's
  year under the month.
- Fixed-width things size their text from their box: large control center and shade tiles are inline-size containers
  and their names stop at 13% (shade) or 12% (control center) of the tile's content width (`cqi`); home app names shrink to 85% at most to fit their column
  (app.js `fitNames`, one read and one write pass after a layout, never during a drag); Calendar's side margin gives
  way so a day cell stays 44 px wide at 320 px.
- Live changes: a Text size or theme change writes theme.css; Home, Settings, the overlay and the lock screen swap it
  in place and lay out again (app.js relays the grid on the link's load). The open app gets it too since 2026-11-18:
  app.js `frameRetheme` sends `{phone:"theme"}` (theme/app-bridge.js) or calls `window.__pkRetheme` (theme/app-kit.js),
  which loads the new sheet beside the old one and drops the old one once it has loaded (no reload, no unstyled frame;
  `pk-theme` fires on document for apps that measure text in script). Display size changes the window size, which every
  page already follows.
- Outside the web pages: GTK apps follow Text size through `text-scaling-factor` and Display size through the output
  scale; foot's font is 11 pt x Text size (scaled by the output; touch settings from `/etc/xdg/foot/phone.ini`); the keyboard keeps its size on the glass at every
  Display size (layouts.zoom). Android (Waydroid) follows both: `bin/phone-waydroid fit` sets the density to 160 x
  the scale (Small 320 dpi, Default 384, Large 432, Larger 480, Largest 540; an Android dp is then one logical px) and
  `font_scale` to the Text size. The server runs it after each change while Android is running, and `start` runs it;
  `phone-waydroid density N` pins a density by hand, `density auto` goes back to following.

Testing: `port/tools/harness/run --only matrix` walks Home (grid, dock, widget, dots), its long-press menu, edit mode, a
folder, the App Library, search (empty and typed), the welcome, the app switcher, the confirm sheet, every Settings page and its sub-pages, the Agents and Mods apps,
the shade, the control center, the lock screen, its keypad, the always-on view and every built-in app's first screen at
320 px 130%, 320 px 150%, 360 px 200%, 400 px 115%, 450 px 100% and 540 px 90% (`MATRIX=320:1.3,450:1` picks combos).
Besides the overflow and 44 px checks it fails on cut text (`lib/checks.mjs textClip`: a label of 28 characters or
fewer cut by overflow or an ellipsis; longer cut text is listed as a note; `ignore.json` `textClip` holds accepted
ones) and on a live change that leaves a stale layout (Text size changed with Mods open: Mods must take the new size,
and Home must match a fresh load). About 4 minutes per combo; shots in `out/matrix/<w>-t<text>/`.

### The scale block

At the end of `theme.css` the server keeps one marked line and rewrites it on every change:

```css
/* phone:scale */ :root{--ui-scale:1;--text-scale:1;--accent:#6EA8FF} /* /phone:scale */
```

`--ui-scale` is always 1 (the compositor scale does the real work), `--text-scale` is the text
setting, and `--accent` appears only when an accent override is saved (Settings accent swatches or `accent` in the API). Choosing a new theme clears the override, so the theme file's own `--accent` applies. Never put these three in a theme file.
The block is stripped and re-added with a regex, so keep the marker comments intact if you ever touch it.

### Dark mode schedule and Bold text (2026-11-06)

- Settings > Appearance > Dark mode: Manual (the control center's tile and Theme), Sunset to sunrise, or Custom (From,
  To). `shell/darkmode.mjs` switches at each edge the way the tile does (From wallpaper: `dynamicMode`; any other theme:
  the light theme, then back to the dark theme it left). A manual switch holds until the next edge. Sunset and sunrise
  come from the last known position (never starts the GPS); without one the window is 19:00 to 07:00. One timer to the
  next edge, checked again after each wake (timers stop in suspend). `settings.json` `darkSchedule`.
- Settings > Appearance > Text and display size > Bold text: `appearance.boldText`; the shell pages set `html[data-bold]`
  and draw text with a 0.035em stroke in its own colour (style.css, overlay.css), about one weight step, as iOS's Bold
  Text. Apps built on the kit do not follow it yet.

## Variables

Every theme file defines all 42 of these (same names in every shipped file). A theme that lacks the three added later (`--shadow-pop`, `--shadow-card`, `--scrim`) still works: style.css falls back to dark defaults.

| Group | Variables | Meaning |
|---|---|---|
| Surfaces | `--bg` | Page background |
| | `--bg-outer` | Backdrop outside the screen frame (not used by the current UI, kept in every theme) |
| | `--surface`, `--surface-2`, `--surface-3` | Raised panels, inputs, nested panels |
| | `--card` | Cards and sheets |
| | `--border`, `--border-2` | Hairlines, stronger hairlines |
| | `--track`, `--dot-off` | Slider tracks (not used by the current UI), inactive dots and indicators |
| Text | `--text` | Main text |
| | `--text-dim`, `--text-dim-2` ... `--text-dim-5` | Secondary text in steps; -2 is icons and small labels, -4 and -5 are the monospace captions |
| | `--text-label` | Section labels |
| Color | `--accent`, `--accent-text` | Primary action color and the text on top of it |
| | `--danger`, `--ok` | Errors, success |
| Tiles | `--tile-from`, `--tile-to`, `--tile-border` | Gradient and border of app tiles |
| Status bar | `--bar-bg`, `--bar-text`, `--bar-text-dim` | Top bar |
| Shape | `--radius`, `--radius-sm`, `--radius-md`, `--radius-lg`, `--radius-card`, `--radius-round`, `--radius-pill` | Corner radii; `round` is for circles, `pill` for capsules |
| Type | `--font`, `--font-mono` | Font stacks (Geist, Geist Mono; fall back to Inter, Noto Sans, JetBrains Mono Nerd Font) |
| | `--label-transform`, `--label-tracking` | `uppercase` or `none` for labels, letter spacing |
| Depth | `--shadow-pop`, `--shadow-card`, `--scrim` | Shadow of popups and menus, shadow of switcher cards, dim layer behind menus and sheets. Light themes use warm, light values |
| Backdrop | `--wallpaper` | A CSS `background` image value layered over `--bg` (`background: var(--wallpaper), var(--bg)`) |

Structure is just variables too: `bloomberg.css` has 0 to 2 px radii, a monospace body font and uppercase labels.

## Optional variables (all with fallbacks)

A theme may leave these out. style.css and overlay.css read them as `var(--x, fallback)`.

| Variable | Use | Fallback |
|---|---|---|
| `--elev` | Elevation of cards, composers and trays. Light themes: a 1px soft shadow. Tron: a faint cyan glow | none |
| `--glow-on` | Glow on active controls (switch on, selected chip, primary button, control center tile on) and focus rings | none (focus ring falls back to a 3px accent tint) |
| `--seg-track`, `--seg-thumb` | Segmented control track and selected thumb. Light themes use `--surface-2` and `--surface` so the thumb reads as raised. Settings also paints the knob of an off switch with `--seg-thumb` (with a soft shadow) | `--surface`, `--surface-2` |

## Design scale

This is the polish layer, the last block of `shell/ui/style.css`, which refines the earlier rules. Spacing steps: 4, 8, 12, 16, 20, 28 px (`--s1` to `--s6` in style.css, scaled by `--u`). Radii: `--radius` 16,
`--radius-sm` 12, `--radius-md` 20, `--radius-card` 24, `--radius-lg` 28, pill and round for capsules and circles.
Borders are 1px: `--border` between rows inside a card, `--border-2` around a card or sheet.
Surface layering from back to front: `--bg`, `--card` (grouped lists, session cards), `--surface` (rows, inputs,
composer), `--surface-2` (sheets, popups, chips, tiles), `--surface-3` (steer composer, pressed keys).

Type: page title 32/600, sheet and nav title 16/500, row label 15/400, secondary text 13, caption 12 (Geist Mono
for numbers, paths and timestamps), section header 11.5/500 in Geist Mono with the theme's `--label-transform`
and `--label-tracking`. Numbers use tabular figures. Pressed states: buttons scale to 0.95 in 140 ms, list rows tint
by 6 to 7 percent, text buttons drop to 55 percent opacity. Nothing in a page animates anything but transform and
opacity, and there are no filters or blurs.

## Tron

Pure black OLED, electric cyan accent `#2EE6FF` (`--accent-text` `#001317`, 12.5:1), orange `#FF7A1A` for
danger (the rival color), `#3DFFB4` for ok. Borders are translucent cyan (`rgba(46,230,255,.16)` and `.28`),
labels are uppercase with 0.1em tracking, radii are tighter (12, 8, 12, 20, 16). `--glow-on` is a 1px cyan ring plus a
12px glow and `--elev` a faint 8px glow, both box-shadow only. `--wallpaper` is five static CSS gradient layers: a
cyan horizon line and glow at 62% height, a black cover above it, five horizontal grid lines that bunch toward the
horizon, a fan of grid lines from the vanishing point (a repeating conic gradient, 0.07 degree wide), and a fade
that hides aliasing near the horizon. No animation. The terminal palette uses neon colors on black.

## Fonts and contrast

`--font` is `"Geist", "Inter", system-ui, "Noto Sans", sans-serif` and `--font-mono` is `"Geist Mono", "JetBrains Mono Nerd Font", ui-monospace, monospace` in every theme (Bloomberg uses the mono stack for both). Both Geist files are variable (100 to 900) and preloaded in `index.html`. Text sizes are set in style.css with `--t`; the lock clock uses weight 200 and tabular numbers.

Every shipped theme passes the checks below (a small node script reads each theme css; see `OMARCHY.md`): `--text` at 7:1 on `--bg`, `--card`, `--surface` and `--surface-2`, and the pairs below at 4.5:1 (accent at 3:1). The original themes pass WCAG AA (4.5:1) for `--text`, `--text-dim` and `-2` to `-5`, `--text-label`, `--danger` and `--ok` on `--bg`, `--card` and the surfaces they sit on, and for `--accent-text` on `--accent`. When you edit a theme, check these pairs. When the owner picks an accent the theme's `--accent-text` does not suit, app.js swaps in black or white for `--accent-text` (home page only).

## index.json schema (as parsed by `appearance.mjs`)

The file is a JSON array (or `{"themes": [...]}`). Entries without a string `id` are dropped.

Example (colors are placeholders, copy a real entry from the file):

```json
{
  "id": "midnight",
  "name": "Midnight",
  "mode": "dark",
  "accent": "#6EA8FF",
  "bg": "#0B0D14",
  "surface": "#12151F",
  "text": "#E7EAF3",
  "terminal": {
    "background": "#0B0D14", "foreground": "#E7EAF3",
    "regular0": "#...", "regular1": "#...", "regular2": "#...", "regular3": "#...",
    "regular4": "#...", "regular5": "#...", "regular6": "#...", "regular7": "#...",
    "bright0": "#...", "bright1": "#...", "bright2": "#...", "bright3": "#...",
    "bright4": "#...", "bright5": "#...", "bright6": "#...", "bright7": "#..."
  }
}
```

| Field | Used for |
|---|---|
| `id` | Required. Matches the css file name |
| `name` | Settings list |
| `group` | Optional. A group name starts a labelled section in the Settings picker (used for `Omarchy`) |
| `mode` | `"dark"` or `"light"`; decides the GTK color scheme (a boolean `dark` field also works and wins; no mode means dark) |
| `accent` | Default accent shown when no override is set |
| `bg` | Hyprland background color (6 hex digits) and the terminal background fallback |
| `surface`, `text` | Settings swatches and the theme card over the wallpaper; `text` is also the terminal foreground fallback. Keep `bg`, `accent`, `surface` and `text` equal to the css values |
| `wallpaper` | Optional. A stock wallpaper file (`theme/wallpapers/`) the theme was made for. The picker offers it when the theme does not suit the current wallpaper (see Harmony) |
| `terminal` | foot colors. Accepted forms: `{background, foreground, regular0..7, bright0..7}`; `{bg, fg, palette\|colors: [16 hex]}`; or a bare array of 16 hex colors. Entries that are not 6-digit hex are skipped |

The server writes `~/.config/foot/colors.ini` as a `[colors]` section from it and makes sure
`~/.config/foot/foot.ini` has `include=~/.config/foot/colors.ini` first and a `font=...:size=N` line.
Open foot windows keep their old colors; new ones use the new palette.

## Make a theme

1. `cp theme/themes/graphite.css theme/themes/dusk.css`
2. Edit the header comment (`/* name: Dusk, mode: dark, accent: #FFB86B */`) and the variables.
   Keep readable contrast: `--text` on `--bg`, `--accent-text` on `--accent`.
3. Add an entry to `theme/themes/index.json` with the same `bg`, `accent`, `surface`, `text`,
   optionally a `wallpaper` from `theme/wallpapers/`, and a full `terminal` palette (16 colors, ANSI order: black, red, green, yellow, blue,
   magenta, cyan, white, then the bright set). Validate: `python3 -m json.tool theme/themes/index.json >/dev/null`.
4. Apply it: `POST /api/appearance {"theme":"dusk"}`.
5. Screenshot the home screen and the Settings view (`POST /api/navigate {"view":"settings","section":"appearance"}`), then commit.

Wallpaper: put an image in `theme/wallpapers/` and set, in your theme file,
`--wallpaper: url(/theme/wallpapers/dusk.jpg) center / cover, linear-gradient(var(--bg), var(--bg));`.
Keep images small (under 500 KB; the phone is also your editor). The server serves jpg, png and webp.

## From wallpaper (dynamic theme)

A pseudo theme with the id `dynamic`, always the first card in the picker (Settings > Appearance and the
customize sheet). It has no css file and no entry in `index.json`; `GET /api/appearance` adds the card
(`{id:"dynamic", name:"From wallpaper", dynamic:true, bg, surface, text, accent, seeds, empty}`).

- Apply: `POST /api/appearance {"theme":"dynamic"}`. Light or dark: `{"dynamicMode":"auto"|"dark"|"light"}` (default `dark`;
  `auto` is light when the wallpaper is bright overall). Both are kept in settings.json.
- `theme.css` is then the Graphite (or Paper, for light) file plus one generated line
  `/* phone:dyn */ :root{...} /* /phone:dyn */` that overrides surfaces, borders, text steps, accent, accent text,
  danger, ok and tiles. The scale block still comes last, so an accent swatch wins over the generated accent.
- Module: `shell/dyntheme.mjs`. The wallpaper is decoded once by ImageMagick (`nice convert`, 48x48 raw RGB,
  about 60 ms), the seed colors are cached in `~/.local/share/phone/dyn-cache.json` by file name, size and mtime.
  Seeds are the strongest hue clusters (population times chroma, 24 hue bins), up to three. Tones are built in
  OKLCH like Material You tonal palettes and gamut clipped. Every text pair is pushed until it passes: `--text` 7:1,
  the dim steps, label, accent, danger and ok 4.5:1, each on `--bg`, `--card`, `--surface`, `--surface-2`, `--surface-3`;
  `--accent-text` on `--accent` 4.5:1 or better. A gray wallpaper gives a neutral palette.
- Re-derived when the wallpaper changes (POST with `wallpaper`), when `dynamicMode` changes, and on the next
  `GET /api/appearance` if the wallpaper file itself changed (size or mtime) or settings.json was edited by hand.
  Dim and blur changes do not re-derive. A new wallpaper clears the accent override, like a new theme does.
  Nothing polls or watches; with no wallpaper picked the theme is plain Graphite and the card is dashed.
- Foot colors use the base theme's ANSI palette with the generated background and foreground; Hyprland's
  background color and the GTK scheme follow the generated mode.
- Quick check of the math off the phone: `node -e` against `shell/dyntheme.mjs` (`derive`, `palette`, `contrast`).

## Liquid Glass (all themes)

Settings > Appearance > Glass (a 0 to 100 slider, saved as `glass` in `/api/appearance`, default 40) turns the
home screen's panes into tinted glass. It is one material for every theme, built from the theme's own variables,
so a new theme gets it with no extra work. Files: `shell/ui/glass.css` (the rules), `shell/ui/glass.js`
(`applyGlass(level)`: sets the variables below on `<html>`, once per change), loaded by `index.html` and
`overlay.html`; customize.js applies it from the `appearance` event, overlay.js from the same event and one
GET at start.

- 0 removes `data-glass` and every variable: no rule in glass.css applies, no backdrop-filter exists.
- Above 0, `html[data-glass="dark"|"light"]` (from the luminance of `--bg`) and `--glass-k` (0 to 1) drive:
  fill (the pane keeps `--glass-fill` of its theme colour; less is taken off panes harmony.js already made
  see-through, `--glass-fill-w`), frost (`backdrop-filter: blur(--glass-blur) saturate(--glass-sat)`, blur
  reaches its cap of 12 px at 80), a sheen gradient on the top half, a 1px bright rim, a top specular line,
  a faint inner edge glow and a soft drop shadow, and rounder corners (at least 26 px cards at 100).
- Live blur only on panes that are few or sit still while shown: the Agents hero card (only while the Agents
  page is the current one: `#ag-hero.blur` fades in a frosted pane under the card, `#ag-hero::before`, app.js `heroBlur`), the open folder (not while it moves: `.fo-panel.mv`
  turns the blur off for its open and close), menus and popups, the chats sheet, the confirm sheet, the customize
  sheet, the search field and the lock screen media card. Not on the folder tiles of the home grid. List rows,
  Settings cards and tray tiles get the look without the blur.
- Full screen pages (Settings, the thread sheet) lay their tint over `--wall-soft`, the wallpaper customize.js
  already blurred once on a canvas, so scrolling them costs no live blur.
- Trays and banners (overlay) cannot blur the apps under them (another Wayland surface): they are tinted
  panes that stay mostly opaque (`--glass-tray` 81 to 85 percent at 100, banners 84 to 88).
- Motion: a press tint on rows and the sheet sheen (one 700 ms sweep when the chats sheet or confirm sheet
  opens; not on the folder, its `background-position` sweep repainted the whole panel in every frame). Nothing
  animates at rest.
- Cost, measured on the phone 2026-10-18 (kernel #150): pager settles p95 18 ms at
  0, 40, 50 and 100 (blur cap 12 px); a 20 px cap gave a 28 ms frame and a higher GPU clock, so 12 it is.
  Trays p95 21 ms at 0 and 40. GPU 0 percent with the page still at every level.
  Folder open and switcher open at 120 Hz, 2026-10-19: before the changes above, Glass 40
  gave a folder open of 20 to 35 frames with p95 24 to 123 ms (Glass 0: 43 to 47 frames, p95 12 to 14) and a switcher open
  of 44 frames with 18 over 12 ms; after, folder 38 to 43 frames p95 19 to 21 and switcher 52 to 54 frames p95 16 to 17,
  the same as Glass 0.

## Live wallpapers (shell/ui/livewall.js)

Five moving wallpapers, picked from the "Live" row of the wallpaper picker (customize sheet and Settings >
Appearance) or `POST /api/appearance {"livewall":{"look":"water","always":false}}` (`null` turns it off; the image
or colour wallpaper stays saved underneath). Looks: `water` (a pool seen from above; a tap on empty wallpaper sends
a ripple), `chrome` (liquid metal), `matrix` (falling glyphs in the accent), `ink` (smoke in a void), `shards`
(holographic glass shards). `blackhole` (Event horizon), `oilslick` (Oil slick) and `tron` (Tron grid) were removed on
2026-11-18 at the owner's request; a saved look that no longer exists reads as off (`appearance.mjs` `current()`), so the
still image or colour saved underneath shows again.

- The lock screen (phone-locker's lock.html, its own WebView) draws one frame of the look with the same shader
  (`lookStill`, at the look's own fraction of the panel, the accent, clock T 7) and uses it as an image wallpaper,
  contrast fit included; the CSS stand-in only without WebGL (aodfix, 2026-11-18: it drew Rain as thin stripes).
- How it draws: one WebGL fragment shader per look into a canvas at 1/5 of the panel (1/3 for `matrix`, whose
  glyphs need the pixels), stretched by CSS behind the pages (`#livewall`, inserted after `#wall`). Text colours and
  the glass are tuned from each look's mean colour; the lock screen and the blurred backdrops show a still frame
  captured when the look is picked, at page load and each time the screen goes off: a synchronous quarter size copy
  (about 35 ms; `toBlob` answered only at the page's next rendering update, which a dark screen does not give, so
  the wake showed the old still or the CSS gradient first). `phoneLiveWall().stillMs` has the last one's time.
- When it moves ("moments", like iOS): the unlock, coming back home, page swipes, pull downs and touches on the home
  screen. Each moment eases out over about two seconds, draws its last frame and stops requestAnimationFrame. Never
  with the screen off, in AOD, under the lock screen (also not while it is dragged or flies off: the unlock moment
  starts when it is gone; started at the finger's landing, its first WebGL frames took 24 to 70 ms each, together
  with the drag's first frames, 2026-10-22), under an app, Settings, a thread or the switcher, under open search (a
  pull's moment gets 0.6 s more once search opens: about 100 frames instead of 470), or with Reduce motion. A launch (the page's launch ghost) or a `phone-away` event marks an
  app in front; `phone-home` clears it.
- "Always moving" (`always: true`, off by default): a slow drift at 30 fps from a timeout (no rAF) while home is in
  front. Costs power, see below.
- Water ripples: a 72x160 height field stepped on the CPU at 60 Hz only while a ripple is alive, uploaded as an
  11 KB texture each frame; cleared and stopped when it has died down. Taps reach icons as before (passive listeners;
  a finger on an icon, label or folder never makes a ripple).
- No WebGL: a CSS gradient still per look. `window.phoneLiveWall()` in the home page returns the state and the last
  moment's frame stats; `log: true` in the setting writes one `livewall: moment {...}` journal line per moment.

- The low resolution picture is drawn into a texture and a second pass draws it at the panel's full resolution
  (linear filtering plus one 8-bit step of dither), because WebKitGTK does not smooth a canvas stretched by CSS.

Cost, measured 2026-10-19/20 on kernel #152:
- Moments mode at rest: 0 display commits, GPU suspended, panel at 60 Hz, home WebKit 5 ms CPU per s (the same as a
  still image). On battery, lit Apps page at 30% backlight, 60 s A B A B: still image 1770 and 1759 mW, water at rest
  1664 and 1646 mW (no frames in either; the gap is noise, not the wallpaper).
- Always moving (water, 45 s windows): 3016 mW against 1697 to 1733 mW still, so about +1.3 W. 28 frames a second,
  home WebKit about 120 ms CPU per s, GPU powered the whole time at 220 MHz (load 16 to 19%, about 6 to 7 ms of GPU
  time per frame including Hyprland's composite). Use it for videos, not all day.
- A water ripple burst (three taps): about 1.5 s of WebKit CPU over 7 s, then it stops on its own.
- With an app in front (also without the launch ghost): 0 commits, 5 ms CPU per s.
- Page swipes (home3 lane, 2026-10-22, water, four swipes 2.5 s apart in a 12 s window, gpustat): each swipe  ran a moment of about 3.9 s, 447 to 470 frames at 120 Hz, so swiping through pages kept the GPU powered 73 to 74% of the  window (17% with a still wallpaper), 84 display commits a second (16) at a mean powered clock of 457 to 464 MHz. The pager's  own frames were no worse with the moment running (settle 40 frames, longest 10 to 13 ms either way). Since then the slow tail  of a moment (no finger, the offset within about 10 panel px and the zoom at rest, no ripple, the clock easing out below  0.6) draws every second vblank, where the picture moves about a pixel per frame, and the ease-out ends at speed 0.02  instead of 0.01: 299 to 314 frames per swipe (112 to 113 of them at half rate), 58 commits a second, GPU powered 67%  at a mean clock of 357 to 386 MHz, USB input 737 to 754 mA against 887 to 938 before (598 to 762 with a still  wallpaper; the phone was charging). `lastMoment.half` counts the half-rate frames; its gaps list only full-rate ones.  `port/tools/perf/wallprobe.sh` measures this.

## Wallpaper, icon style and shape (not part of a theme)

These three are owner choices that survive theme changes. The home page applies them live from
the `appearance` event (no reload): `data-icon-style` and `data-icon-shape` go on `<html>`, and a
custom wallpaper overrides `--wallpaper` there with an inline style, so it wins over any theme's
own value. Choosing "Theme" (`wallpaper: null`) removes the override and the theme's `--wallpaper`
shows again. The lock screen uses the same `--wallpaper`.

- Stock app icons: `theme/icons/<id>.png` (full colour) and `<id>-mono.png` (white mask, no longer used by the
  icon styles, which derive their glyph from the colour icon), served by `GET /api/appicon`. Seven are generated so far: settings, files, terminal, notes, weather,
  calculator, clock. The rest of the stock set (music, photos, camera, calendar, messages, phone, contacts,
  mail, store, browser, app) still waits on the image generator quota and falls back as described in docs/APPS.md
  ("Icons"). Icons are generated raster images, never SVG. Third-party apps keep their own icons.
- Stock wallpapers: `theme/wallpapers/*.jpg` listed in `theme/wallpapers/index.json` as
  `[{"file":"dusk.jpg","name":"Dusk","mode":"dark"}]`. Optional smaller previews with the same
  file name in `theme/wallpapers/thumbs/` are used for the picker strip. A missing or empty list is
  fine, the picker then shows only "Theme" and the solid colors. The stock set (since 2026-11-18) has 30 images: 20
  made for Weirdfish with Google Gemini (ten subjects, each as `NAME.jpg` dark and `NAME-light.jpg` light, full-frame
  compositions that stay legible through tone: dark ones under about 0.10 mean luminance, light ones over 0.40) and
  10 NASA, ESA and partner space photos (public domain or CC BY 4.0, four with a little dim baked in). All are
  1080x2412 progressive JPEG of 110 to 520 KB (the grainy Riso Bloom is the largest), with 270x603 thumbs. The older GNOME, KDE Plasma and Apple images were
  removed that day; a saved setting that points at a removed file reads as no wallpaper (`appearance.mjs`
  `current()`), so the theme background shows until a new one is picked. Masters, prompts and the crop pipeline are
  kept by the maintainer and not published. Sources and credits are in
  `theme/wallpapers/CREDITS.md`. A new stock
  image needs a free license and a line there, unless the owner explicitly asks for it.
- Own images: drop jpg, png or webp files into `~/.local/share/phone/wallpapers/`; they appear first
  in the picker. Use portrait images of about 1080x2400.
- `dim` (0 to 0.6) darkens the image with a black layer so icons and text stay readable. `blur`
  blurs the home pages only (a small canvas copy, not a CSS filter).
- Pickers: long press an empty spot of Home or Apps (customize sheet) or Settings > Appearance.
- Text on the wallpaper: `customize.js` sets `--on-wall` and `--on-wall-dim` on `<html>` from the wallpaper's
  luminance (solid colours are computed; images are sampled once on a 24 px canvas and cached, with the dim layer
  counted in). White text below a relative luminance of 0.179, else near-black. Only text drawn straight on the
  wallpaper uses them (home status bar, Agents title and labels, app labels, page dots, lock clock); the rule block is at
  the end of `style.css`. With no wallpaper set the variables are removed and the theme's own text colours apply.

### Legibility over wallpapers

`customize.js` samples each image wallpaper once (24 px canvas, cached) for the whole picture and for the top
8 percent (the status bar). It picks white or near-black text from the mean, then checks the contrast against the
worst 15 percent of pixels (bright specks behind white text, dark ones behind dark text), with the dim layer counted
in. It sets on `<html>`: `--on-wall`, `--on-wall-dim` (labels, titles, lock clock), `--on-bar`, `--on-bar-dim` (status bar),
`--on-wall-shadow` (a soft text shadow in the opposite tone, 18, 30 or 45 percent by how busy the image is) and
`--bar-scrim-bg` (a short black fade behind the status bar, only when the top is bright and busy). All unset when no
wallpaper is picked, so themes look as designed. No filter or backdrop blur is used (pages must stay cheap while they slide).
Theme contrast audit (all 32 css themes, `--text` 7:1, the rest 4.5:1, accent 3:1 on `--surface-3` as well): all pass.

## Harmony: a theme over the owner's wallpaper

Theme files define opaque surfaces made for the theme's own background. When the owner picks a wallpaper,
`shell/ui/harmony.js` (called from `customize.js`) adapts the layers that sit on the picture, so any theme
looks intentional on any wallpaper. It changes no theme file and nothing on disk.

- Where: the app pages
  (`#track`: surfaces only, for folder tiles) and the lock screen cards (`#lock`). Apps, Settings, sheets, the
  trays and the keyboard keep the theme as designed (they sit on the theme's own `--bg`).
- What: `--surface`, `--card`, `--surface-2`, `--surface-3`, `--border`, `--border-2` become glass: the theme's
  colour, tinted toward the wallpaper's hue (OKLab mean of the region; neutral themes like Bloomberg, Graphite
  and Paper take the hue fully at low chroma, themes with their own colour keep most of it), at an opacity
  picked per region (header and agent chips, thread list, composer).
- Opacity: 0.62 (dark) or 0.72 (light), plus up to 0.26 on a busy picture, plus more when glass and picture are
  far apart in lightness (white glass at 70 percent over black reads as grey); then raised until `--text`
  reaches 4.5:1, and 7:1 where that stays at or below 0.9. Range seen over all themes and stock wallpapers:
  0.62 to 0.96.
- Text: `--text`, `--text-dim` to `-5` and `--text-label` that fall under 4.5:1 on the glass are pushed in OKLCH
  lightness (hue and chroma kept) until they pass; the accent until 3:1 (`--accent-text` swaps to black or white
  if needed). Contrast is measured against the worst sample of the region, each sample being the mean of a
  block of the picture (a 20x44 grid), with the dim layer counted in.
- `--glass-shadow`: a soft shadow (light glass) or a top highlight (dark glass) when card and picture are close in
  tone. style.css reads it on rows, chips and the composer. The dashed "Sign in" chip takes the on-wall colours.
- When: once per wallpaper change and once per theme or accent change (the `load` event of `#theme-link`). The
  wallpaper is sampled once and cached. About 3 to 15 ms of math per change; no timers, nothing while idle. No
  wallpaper set: nothing is applied and the theme looks exactly as designed.
- Check it: `window.phoneHarmony()` in the home page returns the last result (opacity, busyness, tint, lowest
  contrast and the pushed variables per region).
- Audit (2026-10-17): 32 theme css files x 14 stock wallpapers plus a busy and a bright test image x 4 regions x 7
  text colours, each against every sample of its region: lowest 4.54:1. The node script calls `glassFor` from
  harmony.js, which needs no DOM.

### Theme picker over the wallpaper

With a wallpaper set, each theme card (customize sheet and Settings > Appearance) shows that wallpaper with the
theme's glass card and its text and accent bars on it (`previewGlass`), and a dot in the corner marks the
themes that suit it (`fitScore` 0.85 or more: mode first, a dark theme on a dark picture, then hue, the same hue
family or a neutral theme; complementary hues score lower). Picking a theme that does not suit the wallpaper
and that names its own `wallpaper` in index.json shows one row under the cards: "<Theme> was made for
<Wallpaper>" with Use it and Keep mine. Nothing changes the owner's wallpaper without that tap.

