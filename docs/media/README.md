# Screenshots and logo

Screenshots, setup renders and the logo referenced by the README and documentation: captures from the development
phone, single frames from 60 fps screen recordings, rendered first-boot setup screens, and the Weirdfish logo.

## Images

Every JPEG here is a screenshot or a frame of a screen recording, never a camera photo. Each was scaled down, saved
as JPEG with all metadata removed (ImageMagick `-strip`), and checked against the list at the end of this page.

| File | Shot | Blurred or changed |
|---|---|---|
| `hero.jpg` | Home screen with the stock icons, on the owner's wallpaper (Windows XP "Bliss", (c) Microsoft, shown as set on the phone; not shipped), 900 px wide; 2026-12-07 | nothing needed |
| `themes.jpg` | Home screen with the glass icon style and the water live wallpaper; 2026-12-07 | nothing needed |
| `shade.jpg` | Notification shade with quick tiles, the media card (a generated demo track, "Tidepool" by "Weirdfish Demo") and a demo reminder; retaken on the release image 2026-12-06 | Wi-Fi tile subtitle (the real network name) |
| `agent-browser.jpg` | The agent reading a Wikipedia page in Chromium | nothing needed |
| `agent-undo.jpg` | An agent session in the Agents app with Undo | nothing needed |
| `voice.jpg` | The voice assistant's answer card | nothing needed |
| `widgets.jpg` | The home screen's Widgets sheet (edit mode > Widgets); 2026-12-07 | cropped below the first row of the owner's home screen icons |
| `camera.jpg` | The Camera app, viewfinder dark (nothing in front of the lens); 2026-12-07 | the last photo's thumbnail, pixelated |
| `settings.jpg` | The top of Settings; 2026-12-07 | the Wi-Fi network name |
| `agents.jpg` | The Agents app's start page; 2026-12-07 | the list of recent chats (the owner's own requests) |
| `agent-done.jpg` | An agent chat ending in Done (a Christmas live wallpaper request); 2026-12-07 | nothing needed |

`weirdfish-logo.png` is the Weirdfish logo, a copy of `initramfs/splash/assets/weirdfish-512.png` (512x489 PNG with
transparency) with all metadata chunks removed. It is shown at the top of the README.

`widgets.jpg`, `agent-done.jpg` and the trust setting are newer than the 8.2 image: the development phone runs the
source in this repository.

`setup/` holds the first-boot setup pages shown in [docs/INSTALL.md](../INSTALL.md), section 10. They were rendered
on 2026-12-05 from the 8.2 shell code in a browser test harness at the phone's size (1080x2412), with made-up data
("Home" and "Cafe" Wi-Fi, no accounts), not taken from a phone. The harness's "PREVIEW · NOTHING IS SAVED" band at
the top (it never shows on a phone) was painted over. The "Sign in to an AI" and "Your apps" pages are left out: the
harness's agent list was out of date, and its app list showed other companies' app icons.

Not yet captured: lock screen, an Android app alongside a native app, and a photograph of the device.

## Before anything goes in

Take new shots on a phone set up with demo data where you can: a demo user name, made-up contacts, messages and notes, and
no signed-in personal accounts. Then check each image for:

- names, user names, email addresses, phone numbers and account avatars;
- notifications, messages, calendar entries and note text that aren't demo data;
- Wi-Fi network names, Bluetooth device names, IP and hardware addresses;
- places: the map, the weather town, location in the status bar or the voice assistant's answer;
- the IMEI, serial numbers, or anything from Settings > About beyond the model and the kernel build;
- other people's photos or faces, and anything copyrighted on screen.

Strip metadata before adding a file (`exiftool -all= file.jpg` or `convert in.png -strip out.jpg`, then check that `exiftool file.jpg` shows no
location, camera serial or owner fields). Run `tools/release/public-tree --scan` afterwards. Screenshots from the
development phone hold real data: use one only after checking every part of it against the list above and blurring
what it shows.
