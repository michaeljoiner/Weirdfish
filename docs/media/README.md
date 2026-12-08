# Screenshots and video

This folder holds the pictures the README and the docs show: screenshots from the developer's phone, single frames
from the 60 fps screen recordings made for the demo reel, and the first-boot setup pages.

## Images

Every image here is a screenshot or a frame of a screen recording, never a camera photo. Each was scaled down, saved
as JPEG with all metadata removed (ImageMagick `-strip`), and checked against the list at the end of this page.

| File | Shot | Blurred or changed |
|---|---|---|
| `hero.jpg` | Home screen with the stock icons, on the owner's wallpaper (Windows XP "Bliss", (c) Microsoft, shown as set on the phone; not shipped), 900 px wide; 2026-12-07 | nothing needed |
| `themes.jpg` | Home screen with the glass icon style and the water live wallpaper; 2026-12-07 | nothing needed |
| `shade.jpg` | Notification shade with quick tiles, the media card (a generated demo track, "Tidepool" by "Weirdfish Demo") and a demo reminder; retaken on the release image 2026-12-06 | Wi-Fi tile subtitle (the real network name) |
| `agent-browser.jpg` | The agent reading a Wikipedia page in Chromium | nothing needed |
| `agent-undo.jpg` | An agent session in the Agents app with Undo | nothing needed |
| `voice.jpg` | The voice assistant's answer card | nothing needed |
| `mod-neon.jpg` | The home screen restyled into a neon HUD | nothing needed |
| `app-built.jpg` | Focus Timer, an app the agent built | nothing needed |
| `widgets.jpg` | The home screen's Widgets sheet (edit mode > Widgets); 2026-12-07 | cropped below the first row of the owner's home screen icons |
| `camera.jpg` | The Camera app, viewfinder dark (nothing in front of the lens); 2026-12-07 | the last photo's thumbnail, pixelated |
| `settings.jpg` | The top of Settings; 2026-12-07 | the Wi-Fi network name |
| `agents.jpg` | The Agents app's start page; 2026-12-07 | the list of recent chats (the owner's own requests) |
| `agent-done.jpg` | An agent chat ending in Done (a Christmas live wallpaper request); 2026-12-07 | nothing needed |

`widgets.jpg`, `agent-done.jpg` and the trust setting are newer than the 8.2 image: the development phone runs the
source in this repository.

`setup/` holds the first-boot setup pages shown in [docs/INSTALL.md](../INSTALL.md), section 10. They were rendered
on 2026-12-05 from the 8.2 shell code in a browser test harness at the phone's size (1080x2412), with made-up data
("Home" and "Cafe" Wi-Fi, no accounts), not taken from a phone. The harness's "PREVIEW · NOTHING IS SAVED" band at
the top (it never shows on a phone) was painted over. The "Sign in to an AI" and "Your apps" pages are left out: the
harness's agent list was out of date, and its app list showed other companies' app icons.

Still wanted: the lock screen, an Android app next to a native one, and a photo of the phone itself.

The video (`weirdfish-showcase.mp4`, 1 min 49 s, vertical, 60 fps, no sound: the lock screen and media card, home
pages and App Library, quick settings, live wallpapers and icon styles, the keyboard, Chromium with
picture-in-picture, the app switcher, an agent adding a reminder, Ask from search, Settings; the Wi-Fi name, keyboard
suggestions and a few personal rows blurred) is a release asset of 8.2, linked from the README, not kept in the
repository.

## Before anything goes in

Take new shots on a phone set up with demo data where you can: a demo user name, made-up contacts, messages and notes, and
no signed-in personal accounts. Then check each image, frame by frame for video, for:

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
