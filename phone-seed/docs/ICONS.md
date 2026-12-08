# App icons

Every app icon (home grid, folders, dock, search, switcher) is a full-bleed square image that the
shell clips with one CSS mask, `--ic-radius` (squircle 27%, set by Settings > icon shape). Same
shape, size and corner everywhere. Icons are raster images, never SVG.

## Where images come from

`GET /api/appicon?app=ID | class=WINDOW_CLASS | name=ICON_NAME [&mono=1] [&size=PX] [&style=tinted|dark|glass&tone=light|dark&tint=RRGGBB]` (shell/icons.mjs; the old `style=themed` is served as tinted).

- Stock icons: `theme/icons/<id>.png` (full colour) and `<id>-mono.png` (white symbol). Served as they are. `phone` (the Phone app and call notifications, 2026-10-27) uses the "call" glyph of Google's Material Icons (Apache 2.0) on a green plate.
- Everything else (Chromium, Firefox, GNOME apps, Steam, Waydroid apps, web app manifest icons, `.desktop`
  icons, SVG): processed once by `shell/iconplate.mjs`, cached as a 256 px PNG in `~/.cache/phone-icons/`,
  served from there. The artwork is kept.

## What the plate step does

ImageMagick (`magick`, plus `rsvg-convert` for SVG) on a 512 px copy, analysed on a 128 px copy.

- Container (the artwork already is a rounded square: its opaque core fills 84% or more of its box and
  is close to square): crop to the box, stretch to the square, fill the rounded corners from a
  top-to-bottom gradient taken from the artwork's own rim. Mask only, no plate.
- Logo (circle logos, glyphs, soft alpha): trim the transparent padding, scale into the safe zone
  (66% of the plate), centre on a plate. Dark plate (#3a3f48 to #1f2227) when the artwork is light
  (mean luminance above 0.72), soft white plate (#fafbfc to #e4e7ec) otherwise.
- Mono (`&mono=1`): logos only, the trimmed artwork as a white silhouette. Containers answer 404. No longer
  used by the shell (the icon styles below replaced the CSS mask); the route stays for apps.
- Small sources (under 96 px, 2026-10-21). Some apps ship nothing bigger: Half-Life's Steam icon is 32 px with
  9 colours in every local copy (hicolor, the clienticon zip, `valve/game.ico`; the 512 px in `game.icns` is the
  same 32 px blown up). Blowing such an icon up 16x with Lanczos and unsharp left ringing that the icon styles
  stretched into grain. Now flat art (a few colours plus their edge blends, k-means fit under 3% RMS) is
  redrawn: Gaussian upscale to 1024 px snapped back to its own palette, so edges come out smooth and sharp. An
  opaque flat icon with one border colour becomes a logo on a flat plate of that colour (so Half-Life is the
  orange lambda on black, and Glass finds a real glyph). Other small art is upscaled with Mitchell (no ringing);
  a Steam game icon (`steam_icon_<appid>`) of that kind uses a square crop of the game's library capsule from
  `~/.local/share/Steam/appcache/librarycache/<appid>/` (also in hashed subfolders) instead. An `.ico` uses its
  largest frame. `ICDEBUG=1 node shell/iconplate.mjs SRC OUTDIR` prints the flat-art fit.

One magick job at a time, niced. The cache key is the source path, mtime and size, so a changed icon
is redone and nothing is recomputed per render. `prewarm()` fills the cache 20 s after the server
starts. To redo everything: `rm -r ~/.cache/phone-icons` (or bump `VERSION` in iconplate.mjs).
Test one file on a computer: `node shell/iconplate.mjs SRC.svg OUTDIR` writes `-color.png` and `-mono.png`.

## Changing the look

Plate colours, safe zone (`SAFE`) and the container threshold are constants at the top of
`shell/iconplate.mjs` and in `render()`. Shape and corner are CSS only (`--ic-radius`, "app icons"
section of `shell/ui/style.css`). A stock icon you generate yourself should be full-bleed 1024 px
with the symbol inside the centre 60%, no rounded corners.

## Icon styles: Original, Tinted, Dark, Glass (shell/icontint.mjs)

Settings > Appearance > Home screen (also Home's edit mode > Home screen): Icon style, a card per style showing three
of the owner's own icons in it. `iconStyle` in `/api/appearance`:

- `color`, shown as Original: the app's own icon.
- `tinted` (iOS Tinted): the icon as a luminance mask in the accent colour on a plain plate. The glyph keeps its
  inner shading. The plate follows the theme: light theme, light plate; dark theme, near-black plate.
- `dark` (iOS Dark): the plate goes dark (hue kept), the glyph keeps its own colours and is lifted if it would not stand out.
- `glass` (iOS 26 Clear, below): the glyph over the blurred wallpaper.

The tint is the current accent (`--accent`), so a theme or accent change re-tints.

Simplified on 2026-11-18 (owner: "Dark" showed twice, Themed and Tinted looked alike): the Android-like Themed style (the
glyph flat, accent pastel and dark tones) is gone and the Tone choice (Auto, Light, Dark) with it; tone is always the
theme's. Old values still work: `POST /api/appearance {"iconStyle":"themed"}` saves `tinted`, `"original"` saves
`color`, `iconTone` is accepted and ignored (GET always answers `"auto"`), and `/api/appicon?style=themed` answers
with the tinted image.

How an icon is split: the plate is modelled from the colour along the four edges (a Coons patch in OKLab: handles
vertical, diagonal and top-highlight plates), the glyph is whatever differs from it (alpha from colour
distance, scaled by how strong the glyph is). Plate and glyph are repainted in the style's tones. An icon with no
plate (a photo, art that runs to the edge: more than 4 percent glyph in the ring 10 to 30 px in), or a glyph that
covers more than 80 percent or less than 1.2 percent, is turned into a grayscale (luminance, levels stretched) tint of the whole
icon instead, so it never becomes one flat colour. Web app, Android (Waydroid), Flatpak and stock icons all
go through the same path (third-party ones from their `iconplate` colour plate).

Contrast guard: the glyph tone is pushed until its WCAG ratio against the plate is at least 3.5 (the Tinted and
Dark styles); the check reads median luminances. `node shell/icontool.mjs audit [FILES]` (no files: every icon
the shell shows) prints the ratio per style and tone and lists anything under 3:1. Plate-less icons are measured
as the 90th against the 10th luminance percentile (the Dark style only dims them, so a low-range photo can fail).

Cost: each variant is made once (about 40 ms, one at a time, niced), cached as `~/.cache/phone-icons/t-STYLE-TONE-KEY.png`
(key = icon file path, mtime, size, style, tone, tint). The first request of a style, tone and tint combination
renders all other icons for it in the background, so the grid finds them ready (opening the Home screen page asks for
the three sample icons in every style, so its first open warms Tinted, Dark and Glass for all icons once); the page reloads only the images
whose url changed (`restyleIcons` in customize.js). Nothing runs at idle. Delete the cache or bump `VERSION` in
icontint.mjs to redo. Test on a computer: `node shell/icontool.mjs render SRC.png OUT.png tinted dark 3b82f6`.

### Glass, labels and names (2026-10-19 evening)

- Style Glass (iOS 26 Clear): the plate is the shared blurred wallpaper copy (`--wall-soft`, or the colour for a colour
  wallpaper, `--wall-plate`) placed per icon so it lines up with the wallpaper behind it (`--gx`, `--gy`, `--vw`, `--vh`),
  darkened (dark tone, white glyph) or lightened (light tone, dark glyph) by `--gd` so the glyph keeps 4.8:1 against the
  worst 15 percent of the pixels under that icon (`glassAlpha` in shell/ui/labels.js), with a static rim and sheen (`::after`).
  The glyph is a transparent PNG from icontint.mjs (style glass, tint ignored). The tone follows the wallpaper (mean
  luminance above 0.3: light). No live blur, no filter. While a page is dragged the plate texture travels with the icon
  (it is re-aligned when the layout settles). Icons without a plate (photos) stay opaque grayscale. The Glass level
  setting is not used.
- App names: `paintIcons()` in customize.js picks, once per wallpaper or layout change, a colour and text shadow for every
  label from the wallpaper behind that label (luminance grid of the cover-cropped picture, 24 columns), so white wallpapers get
  dark text and dark ones white, with a halo where the picture is busy. Checked against 10 wallpapers (stock, white, black):
  worst label contrast 6.2:1 (halo model, labels.js `labelStyle`). Folder panels keep the theme's text colours (they sit on
  the panel, not the wallpaper).
- Settings > Appearance > Home screen > Show app names (`showNames`, default on): off hides the names on the grid and in folders;
  `measure()` in app.js then uses a 62 px cell, so the rows spread out with no gap. Search, the switcher and the
  App Library keep their names.
- Optical size: the glyph box is scaled to 58 percent of the plate when it is under 46 or over 70 percent; the mask is
  feathered (3x3) and the decode sharpened once (`-unsharp`).
