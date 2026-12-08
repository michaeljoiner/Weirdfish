# On-screen keyboard (phone-osk)

Status 2026-10-17: phone-osk is the default keyboard (the owner's choice, 2026-10-17 11:17).
`hypr/hyprland.lua` runs `/usr/local/lib/phone-osk/switch.sh login` at session start, which
starts the remembered keyboard. Check which one runs with
`systemctl --user is-active phone-osk; pgrep -x squeekboard`. Switch (and remember for the next
login): `/usr/local/lib/phone-osk/switch.sh squeekboard`, back with `switch.sh osk`;
`switch.sh which` prints the choice (`~/.local/share/phone/keyboard/choice`, missing = osk).
`bin/keyboard-theme` restyles squeekboard only while it runs.

phone-osk is our own keyboard: QWERTY with numbers, symbols and emoji, word suggestions,
autocorrect, glide typing, long-press accents, a clipboard strip, key haptics and a mic key for
voice typing. Source: `port/keyboard/` on the build Mac (design, data licences, tests in its
README.md); installed at `/usr/local/lib/phone-osk/`.

## Pieces

| What | Where |
|---|---|
| Service | `phone-osk.service` (user unit, `/etc/systemd/user/`), runs `python3 /usr/local/lib/phone-osk/osk/main.py` with gtk4-layer-shell preloaded, after `phone-wayland-wait` (a live compositor, docs/SOFTWARE.md); no start limit, restarts back off to 30 s |
| Logs | `journalctl --user -u phone-osk` (engine load time, "shown in N ms") |
| Word engine | `/usr/local/lib/phone-osk/engine/libkbengine.so` (C), data in `.../data/` |
| Learned words | `~/.local/share/phone/keyboard/user.tsv` (never sent anywhere; delete it to forget everything) |
| Options | `~/.local/share/phone/keyboard/prefs.json` (written by the keyboard's settings panel) |
| Pinned clipboard items | `~/.local/share/phone/keyboard/pinned.json` (only what the owner pinned) |
| Emoji recents | `~/.local/share/phone/keyboard/emoji-recent.json` |
| Switch keyboards | `/usr/local/lib/phone-osk/switch.sh osk` or `switch.sh squeekboard` (remembered for the next login) |

## How the shell talks to it

The same D-Bus interface as squeekboard: name `sm.puri.OSK0`, object `/sm/puri/OSK0`, method
`SetVisible(b)`, property `Visible`. phone-shell.py uses it to hide the keyboard on workspace
and focus changes, screen off, Back and the nav bar chevron, and to show it when the home page
focuses a field by script. Its layer surface namespace is `phone-osk` (squeekboard's contains
"squeek"), on the TOP layer like phone-nav and squeekboard (the nav bar, mapped first, stays at the very bottom). It was on OVERLAY until 2026-10-18: the home page then kept compositing for 1.4 s after a keyboard hide (89 to 100 frames, 14 to 15 ms average). On TOP the hide burst is 27 to 31 frames in 0.27 to 0.32 s (10 to 11 ms average) and the second burst when leaving to Apps is gone (uiperf lane, `flipprobe`, 3 rounds each; `hyprctl layers`: phone-nav 0 961 450 44, phone-osk 0 675 450 286). It
shows by itself when a text field gets focus or is tapped again (Wayland input method v2
activate) and hides 120 ms after the field loses it. A SetVisible(false) that arrives within
0.4 s of a field activating is ignored: phone-shell hides the keyboard on activewindow events,
which arrive just after an app opens with a focused field.

Test by hand: `busctl --user call sm.puri.OSK0 /sm/puri/OSK0 sm.puri.OSK0 SetVisible b true`.

Motion and the home window (2026-10-21): Hyprland's `keyboard-slide` layer rule (hypr/hyprland.lua) now matches
`phone-osk` too, so the keyboard slides up and down (it only faded before; the rule matched squeekboard's `osk`).
On home the window normally shrinks to end above the keyboard (`fit_home` in phone-shell.py); while search is open
(`osk-over` from search.js) it stays full height and the keyboard covers it, so a hide reveals a grid that is
already drawn (docs/SHELL.md, Search). Search raises the keyboard one frame into its open spring, so it slides up
with the pane. When home comes back with the keyboard up (from an app, an app inside the page,
Settings, or the home gesture on the keyboard bar) the shell grows the home window to full height under the keyboard
first and hides the keyboard 120 ms later (`kb_away`; docs/SHELL.md, Gestures). The same when a text field on home
lets go or the chevron hides it there: the page reports the blur (`kb-away` with `blur`) and the window grows while
phone-osk's own 120 ms hide delay runs.

Touch grant (2026-10-19): a field that re-enables itself must not bring the keyboard back after the owner dismissed it. `phone-shell.py` (class `TouchGrant`) reads the touchscreen with an evdev event mask (only `ABS_MT_TRACKING_ID` passes, so it wakes on finger down and up only) and writes `time.monotonic()` to `$XDG_RUNTIME_DIR/phone-osk-grant` on every finger down. In `osk/main.py` a `SetVisible(false)` while a field is active sets `dismissed_at`; a fresh activate then shows the keyboard only when the grant file is newer than the dismiss (a dismiss older than 15 s no longer blocks, and an explicit `SetVisible(true)` clears it). The journal says "stays hidden: field activated after a dismiss with no touch since" when it blocks one. Test: the maintainer's unpublished notes (a GTK view that cycles its focus on SIGUSR1; the grant is written by hand because phone-touch uses its own uinput device).

Keyboard only on a tap (2026-10-29, owner report: GNOME Software opened with the keyboard over half the screen): a
field that takes focus by itself, with no finger on the screen for `TOUCH_FRESH_S` (1.5 s, env
`PHONE_OSK_TOUCH_FRESH_S`, 0 turns it off), activates the input method but the keyboard stays hidden, like iOS. The
journal says "stays hidden: field took focus with no touch (tap it to type)". A tap on the field shows it (GTK4 and
the browsers send a fresh activate on a tap), and so does an explicit `SetVisible(true)`. No grant file (phone-shell's
touch reader not running) allows every show. `phone-touch` now writes the grant too, so injected taps count as fingers.
Checked on the phone: GNOME Software opens with no keyboard; a tap on its search button brings it up in 103 ms.

## Size (2026-11-17)

Gboard proportions, in design px for a 360 x 804 portrait phone (`osk/layouts.py`): suggestion strip 48, four
rows of 58 (keys about 47 tall and 31 wide after the gaps: 2.7 px each side across, 5.5 down), 2 px above the
rows and 10 below, 296 in all. `layouts.zoom()` turns design px into the compositor's logical px from the
screen's short side (360 logical px wide is 1, the current scale 2 with 540 px is 1.5), so the keyboard keeps the
same size on the glass when the shell's scale changes. `main.py` scales the drawing and divides touches by it;
`tools/osk-drive.py` does the same. Before this the keyboard was drawn 1:1 in logical px and shrank with the
scale change to 294 of 1206 px (24% of the screen, rows 120 panel px apart). Now 438 of 1206 logical px (36%,
rows 174 panel px apart), 40% with the nav bar under it. Measured on the phone with `hyprctl layers`
(`phone-osk 0 724 540 438`).

## How text reaches the app

Typing is committed through input method v2 (`commit_string`). Deletions (autocorrect, a
picked suggestion, backspace after a glide) are BackSpace keys on the virtual keyboard, not
`delete_surrounding_text`: WebKitGTK, which draws the home shell, ignores that request. Text
that follows BackSpace keys waits for the app's next text state (at most 80 ms), because GTK
and WebKit dropped a commit sent right behind keys. Apps without text-input (X11) get
everything as virtual keyboard keys.

Tested on the phone 2026-10-16: Agents box (WebKit), GNOME Text Editor (GTK4), foot (terminal:
no suggestions or capitals), Chromium (omnibox and web pages; it sends no surrounding text, so
suggestions restart after a cursor move), a Qt URL bar (Angelfish, the old default browser, removed 2026-11-21). Landscape uses shorter rows
(about 55% of the 360 px height). 2026-10-17: a GTK4 text view (typing, revert, glide preview,
word delete, editing panel copy and paste, settings, emoji suggestion and search, translate,
dictation with preedit), foot (shows, hides when closed), Chromium `--app` textarea (autocorrect,
glide, emoji in the strip, hides when closed). XWayland and Steam text fields: not tested.

## Measured on the phone (2026-10-16, updated 2026-10-17)

| What | Value |
|---|---|
| Start: exec to ready | 0.35-0.5 s (1.0-1.4 s at boot); word engine maps its base data in 2-3 ms (105-200 ms when it parses the text files, once after a data change) |
| Show | first 110-160 ms, later 15-90 ms |
| Finger lift to commit | 2-3 ms median (12 taps), 10 ms worst |
| Redraw | 1.7 ms median, 3.4 ms p90 (first frame about 40 ms, builds the key cache) |
| Suggest per key (4-gram, 2026-10-27) | 0.13 ms median, 1.1 ms p99, 1.7 ms worst on an A510 core over 300 lines of chat text (tests/phone/bench.py; the trigram engine was 4.9 ms p99 on the same text) |
| Glide decode | finger-like traces in context on an A510: 1.1 ms average, 9.8 ms p99, 15.6 ms worst (was 6.6 / 49 / 95); live preview on partial paths 0.6 ms average, 4.6 ms p99 |
| Glide accuracy | 0.955 top-1 on finger-like traces of the words of real sentences, with their context (0.912 before); on the Mac 0.95 to 0.97 on held-out text. 42 of 42 finger-like glides right in the GTK test view on 2026-10-17 (osk-drive.py glideh) |
| Prediction quality | next word top-1 0.24 to 0.26 and keystroke savings 0.55 on held-out everyday and chat text (0.16 to 0.21 and 0.41 to 0.47 before); one typo per word fixed on space 0.92 to 0.93 (0.67 to 0.69). Details in port/keyboard/README.md |
| Dictation | first words about 1.6 s after the mic tap (speech began about 0.7 s after it); final text 66 ms after the stop tap, or as the 1.8 s silence window closes |
| Hidden, screen off | 0 CPU ticks per minute; wakeups per minute: main thread 7, gdbus 9, gmain 3; 29 MB anonymous after start, 36 MB after use (2026-10-18; was 49 and 52-56 MB); GPU 15-18 MB while shown, about 1 MB 5 min after a hide |

Keyboard up (flipprobe): burst of 26 to 36 frames in about 340 ms, 9.7 to 11.8 ms average, but the first
compositor frame still gaps 20 to 53 ms (the compositor mapping the surface plus the home window's resize; the keyboard
itself draws its first frame in 0.6 ms once warm, 31.8 ms on the first show after a start). Not solved.
The home page waits 220 ms for its size to settle before `layoutPages` runs (it ran 3 times in 240 ms per keyboard
cycle, now 0).

Memory (2026-10-18; model 2026-10-27): the engine maps the language model `data/en.lm` (25 MB,
read-only, shared, pages loaded as used: about 25 MB of RSS after a lot of typing, all of it clean file pages)
and its parsed base data (words, trie) from `~/.cache/phone-osk/kb-base.img` (8.7 MB, was 18 MB), which it writes itself on the first start and again when the files in `data/`
change; its pages are clean file pages the kernel can drop, and learned words stay in the user file as before
(`PHONE_OSK_ENGINE_IMAGE=""` in the unit's environment parses the text files instead). A hidden keyboard keeps
its window and GPU renderer (about 41 MB) so the next show stays at 20-90 ms. It frees them only under memory
pressure: a PSI trigger on `/proc/pressure/memory` (150 ms stalled per 2 s, the same as memd's) that wakes it while
hidden; the next show then takes about 120-190 ms. The log says "window unrealized, GPU renderer released (memory
pressure)". Where the kernel refuses the trigger, or `PHONE_OSK_RELEASE_S` is set in the unit's environment, a
timer does it that many seconds after each hide instead (300 s by default without a trigger, 0 keeps the renderer).
It also keeps the drawn keys of the last four views (lower and upper case, the symbol layers; about 3 MB each), so
an auto-capital or a layer switch does not redraw every key on that keystroke.

`GSK_RENDERER=cairo` saves about 20 MB RSS but costs about 15% more CPU while typing (redraw
3.5 ms), so the unit keeps GTK's default (Vulkan). Latency tests: `PHONE_OSK_TRACE=1` in the
unit's environment logs touch, commit, draw and input method times;
`/usr/local/lib/phone-osk/tools/osk-drive.py` (root) types, glides and taps keys with an
injected touchscreen (`osk-drive.py type "hello" glide world key sugg1`).

## Typing behavior

- Suggestions strip: left is what you typed (in quotes when it is not a word), center the best
  guess, right the next one (or an emoji for the word, such as pizza 🍕). After a space it
  predicts the next word from the three words before (a 4-gram model trained on chat and
  everyday sentences, 2026-10-27). What you type often after the same words moves up: a phrase
  you repeat is soon the first suggestion. Long press a suggestion to remove a learned word.
- Autocorrect runs on space and punctuation, only for words not in the dictionary or learned,
  and uses the words before to choose (`tge` after "see you" is "the"). It also fixes doubled
  and dropped letters (`helllo`, `movi`), missing apostrophes (`dont`, `im`), and a real word
  whose contraction fits much better (`its raining` becomes `it's raining`, `I cant` `I can't`;
  `well`, `were` and `hell` are left alone). Words typed in capitals (`SSD`) and capitalised
  names mid-sentence are not changed into other words.
  Backspace right after it restores what you typed, and so does the quoted word that stays at
  the left of the strip until the next letter. Off in password, PIN, URL, email and terminal
  fields.
- Double space types ". ". Sentences start with a capital (not in terminals or lowercase fields).
- Glide: slide across the letters without lifting; the word it will give shows over the strip
  while the finger moves. Spaces between glided words are automatic; backspace right after a
  glide deletes the whole word.
- Long press a letter for accents; top row letters give their digit (preselected).
- Pages: ?123 (digits and common symbols), =\< (more symbols), and on both symbol pages 1234, a number pad
  (Gboard's: + - * on the left with % above, space, backspace and enter on the right, ABC back to the letters;
  long press * for / × ÷). Number and PIN fields open the plain digit pad by themselves.
- Emoji page: a "Search emoji" pill on top, the grid by category (Recent first), and a bar with ABC, the ten
  categories and backspace.
- Slide on the space bar to move the cursor. Hold backspace to repeat. Slide left from
  backspace to delete whole words (the strip shows what a lift deletes; slide back to cancel).
- Toolbar: the four-square button at the left of the strip (or an empty strip) shows clipboard,
  text editing, one-handed, emoji search and settings.
- Text editing panel: arrows, word left and right, Home, End, Select (arrows then extend the
  selection), Select all, Copy, Cut, Paste, Undo. Combinations go through a small uinput
  keyboard (`phone-osk-keys`), created the first time the panel opens.
- Settings panel (gear): number row, glide typing, autocorrect, suggestions, emoji in the strip,
  vibration (see Haptics below), key height (XS 0.86, S 0.93, M 1.0, L 1.08, XL 1.16 of the row height), one-handed (left or right; the side column swaps sides or goes back
  to full width).
- Emoji search: the magnifier in the toolbar or the search pill on the emoji page; letters type into the query
  in the strip and matching emoji follow it (Unicode CLDR keywords).
- Clipboard: the clipboard icon in the toolbar shows the last 10 copied texts (memory only,
  cleared when the keyboard restarts); text copied in the last 2 minutes shows as a chip. Long
  press an item to pin it (saved in pinned.json until unpinned). Copies marked by a password
  manager are skipped. A copy leaves the list an hour after it was made (pinned ones stay), and if
  it is still on the clipboard then, the clipboard is emptied. The hour counts time asleep:
  the check also runs whenever the screen state changes (`$XDG_RUNTIME_DIR/phone-screen`),
  because the 5-minute check timer stops while the phone is suspended.
- Copied chip: a copy made while the keyboard is hidden shows "Copied" and its first line
  for 2.5 s near the bottom of the screen (`osk/copied.py` posts `POST /api/clipboard/copied`, the
  overlay draws it, `shell/ui/copied.js`); a password manager's copy shows dots instead of text.
  With the keyboard shown, the strip's own chip does that job.
- The keyboard also keeps the clipboard alive: it takes each plain text copy over right after it is made, so it
  still pastes after the app it came from closes (Hyprland drops it otherwise). Password manager copies, images and
  files are left alone. Details and the touch selection menus in every app: docs/TEXT-EDITING.md.
- Haptics (on by default): a `tick` on every key down (since #67 the stock 10 ms full-peak waveform, effect 1:
  the old one peaked at half scale and the owner could not feel it; sent before anything is drawn), a `tick` per step of the space bar cursor, the slide-left word delete and the accent popup, a `press`
  (17 ms) when a long press opens accents. Played through phone-hapticd's socket (`osk/main.py` Haptics): one kept
  connection, non-blocking sends, and a feedback that comes while the previous one still plays (12 ms for a tick)
  is dropped, not queued, so fast typing and fast cursor drags never pile up buzzes. If hapticd is not there the
  keyboard tries again after 2 s, not on every key.
- One switch, two places: Settings > Haptics > Keyboard vibration and Vibration on the keyboard's settings panel
  (gear) are both `settings.json` `haptics.keyboard` (the panel posts `POST /api/haptics {"keyboard": ...}`).
  Strength is the Haptics page's Intensity (hapticd sets the motor voltage). The keys vibrate only when the
  Haptics master switch is on too; with it off the panel's switch shows off and says "Haptics are off in
  Settings > Haptics". A change applies at once while the keyboard is shown (it watches settings.json), else at
  the next show.
- Policy: key vibration is touch feedback, so Silent, Do Not Disturb and Focus leave it alone (as on iOS and
  Android; they govern alerts, which hapticd plays as `alert`). Battery saver has no haptics rule today.
- Checked 2026-11-18 on the phone (osk-drive typing into tests/phone/osktest.py, strace on hapticd,
  PHONE_OSK_TRACE=1): 20 keys gave 20 motor writes; key down to haptic send 0.2 ms (median), hapticd receive to
  motor write 1.3 ms (median); a fast space bar drag sent 6 and dropped 9; with the switch off, 0 writes. Key
  down to first draw 0.6 ms with vibration on, 0.5 ms off; text identical both ways.
- Colors follow Gboard's scheme on top of the theme: dark themes get letter keys clearly lighter than the
  keyboard behind them, light themes white keys on a light grey; shift, backspace, ?123 and the emoji key are
  tinted with the accent (plain grey when the accent is the text colour, as in graphite and oled), Enter is
  filled with the accent (`osk/theme.py`). The key preview and the accent popup float with a soft shadow and a
  hairline edge (`render.bubble_body`), so a white preview still shows over the white keys of a light theme.
- Colors and font follow the theme as applied (`~/phone/theme/theme.css`, so the "From
  wallpaper" theme and the accent swatch count); changes apply the next time it shows.
- `settings.json` keys `keyboard.glide`, `keyboard.autocorrect`, `keyboard.predict` are the
  defaults until the owner changes an option on the keyboard's settings panel.

## Voice typing

The mic key at the right of the strip uses the voice lane's dictation routes (docs/VOICE.md):
`POST /api/dictation/start {"client":"keyboard","stream":true,"silenceMs":1800}`, then
`POST /api/dictation/stop {}` on the second tap, which returns the final text; hiding the
keyboard sends `POST /api/dictation/stop {"cancel":true}`. While dictating, the keyboard reads
`/api/events` for `{type:"dictation", client:"keyboard"}` events: the streaming recognizer's
partial text shows in the strip and as preedit (underlined) text in the field, the level drives
a ring around the stop button, and the final event (Parakeet TDT 0.6B since 2026-11-17, whisper base.en as the fallback, with punctuation, docs/VOICE.md "Models"; the service
stops by itself after 1.8 s of silence) replaces the preedit with the final text. The journal
logs `dictation: first words N ms after the mic tap, final N ms after the stop tap`. The keyboard is a native client and sends no Origin header, which server.mjs
accepts. If the routes are missing the strip says "Voice typing is not set up".

## Troubleshooting

- No keyboard: `systemctl --user status phone-osk`. If the log says "lost sm.puri.OSK0" or
  "input method unavailable", squeekboard is also running: `pkill -x squeekboard`.
- Keyboard up but typing does nothing in one app: the app may have no text-input support; the
  keyboard then types through its virtual keyboard. Chromium needs `--enable-wayland-ime`
  (docs/BROWSER.md).
- Back to squeekboard: `/usr/local/lib/phone-osk/switch.sh squeekboard`.
- Text doubled or a correction left the old word: the app dropped the BackSpace keys. Run with
  `PHONE_OSK_TRACE=1` and compare the `commit -N 'text'` lines with the `im` lines.
