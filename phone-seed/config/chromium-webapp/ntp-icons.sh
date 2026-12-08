#!/bin/sh
# The new tab page's icons (newtab.html), as raster masks (docs/DESIGN-SYSTEM.md 2.6: no SVG in pages): 96 px PNGs,
# black on transparent, drawn by the page in currentColor. From the Adwaita symbolic set on the phone, plus a sparkle
# (AI Mode) drawn here. Run on the phone: sh ntp-icons.sh (needs rsvg-convert and magick).
set -e
cd "$(dirname "$0")"
A=/usr/share/icons/Adwaita/symbolic
rsvg-convert -w 96 -h 96 "$A/devices/audio-input-microphone-symbolic.svg" -o ntp-mic.png
rsvg-convert -w 96 -h 96 "$A/devices/camera-photo-symbolic.svg" -o ntp-camera.png
rsvg-convert -w 96 -h 96 "$A/actions/system-search-symbolic.svg" -o ntp-search.png
# sparkle: a four-point star (centre 48,48) and a small one at the top right
magick -size 96x96 xc:none -fill black \
  -draw "path 'M 44 10 Q 48 40 78 46 Q 48 52 44 86 Q 40 52 10 46 Q 40 40 44 10 Z'" \
  -draw "path 'M 76 4 Q 78 16 90 18 Q 78 20 76 32 Q 74 20 62 18 Q 74 16 76 4 Z'" -depth 8 ntp-sparkle.png
