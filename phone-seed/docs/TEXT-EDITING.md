# Text editing: selection, Cut, Copy, Paste, clipboard

Touch text editing works the iOS and Android way in every kind of app on the phone. One clipboard (the Wayland
clipboard) is shared by all of them, and a copy still pastes after the app it came from has closed.

| Where | Long press | Menu | Who draws it |
|---|---|---|---|
| Shell pages: home, Agents composer, chat transcript, settings, search, overlay, web apps in `apps/` | In a field: selects the word (on an empty spot: puts the caret there). On page text (chat transcript, agent replies, code, `data-textsel`): selects the word | Field with a selection: Cut, Copy, Paste, Select all. Caret only: Select, Select all, Paste. Page text: Copy, Select all | `theme/textsel.js` + `theme/textsel.css` (WebKitGTK has no touch selection of its own; `shell/ui/textsel.js` imports it) |
| Browser and web apps (Chromium) | Selects the word with handles; off text: Chromium's context menu | Cut, Copy, Paste, ... (fields); Copy, ... (page text) | Chromium itself, needs `--touch-events=enabled` (in `config/chromium-flags.conf` and the saved browser command) |
| GTK 4 apps | Entry: GTK's touch bubble; text view: caret with a drag handle (double tap selects a word) | GTK 4: icon bubble (Cut, Copy, Delete, Select all, Emoji). GTK 3: Select all, Cut, Copy, Paste | GTK itself, nothing to set under Hyprland |
| Any app, from the keyboard | Toolbar (four squares) > text editing panel | Select, Select all, Copy, Cut, Paste, Undo, arrows | phone-osk (docs/KEYBOARD.md) |

## Shell pages (textsel.js)

- Loaded by `shell/ui/index.html` and `shell/ui/overlay.html` (`<script type="module" src="textsel.js">`, which imports
  `/theme/textsel.js`); it adds `theme/textsel.css` itself and attaches to each page loaded in `#appframe`, so web apps in
  `apps/` get it with no change. With per-app origins the shell cannot reach into the frame;
  `theme/app-bridge.js` imports `/theme/textsel.js` inside the app instead.
- Gestures: long press 450 ms (10 px slop) selects; drag either handle (the hit point sits on the text line above the
  finger); a tap on the caret of a focused field shows Paste / Select all, a second tap hides it. Typing, a tap
  elsewhere, blur or a page hide closes the menu; a scroll hides it and it comes back 180 ms after the scroll ends.
- Fields use a hidden copy of the field (same box, font, wrapping and scroll) to map a finger to a text offset;
  `input` types text, search, url, tel and password (password: no Cut or Copy) and every `textarea`.
- Page text: only inside `#tr-list, .md, pre, [data-textsel]`. Settings rows and buttons do not select. Put
  `data-textsel` on an element to make its text selectable this way, `data-notextsel` to opt out.
- Clipboard calls: `document.execCommand("copy" | "cut" | "paste")` (the home view sets
  `javascript-can-access-clipboard`), then `navigator.clipboard`. The menu items act on `pointerup`: the menu
  cancels `pointerdown` so the field keeps focus and the keyboard stays up, and WebKitGTK then sends no click for
  that touch.
- `window.textsel.hide()` closes it from page code; `window.textsel.active` tells if it is showing.
- Idle cost: event listeners only; timers run only while a finger is down or right after a scroll.

## Clipboard after the app closes (phone-osk)

Hyprland does not tell clipboard watchers when the app that owns the clipboard goes away (checked 2026-10-19: no
`selection` event after `wl-copy` exits, and a paste then gets nothing). So phone-osk, which runs all the time,
reads each new text copy once and takes it over at once, the way `wl-clip-persist` does on desktops: it offers the
text (all the usual text types, plus `text/html` when the app offered it) under its own data source, marked with
the type `application/x-phone-osk-kept`. Not taken over: password manager copies (`x-kde-passwordManagerHint`),
images, files and other media (those stay with their app). Code: `port/keyboard/osk/wl.py` (`keep_clipboard`,
`keepable`), `osk/main.py` (`read_clipboard`). Cost: one read per copy, nothing while idle.

A side effect: `wl-copy` (which serves until something else takes the clipboard) exits right after a copy now.

After a copy (like Android 13): with the keyboard hidden a "Copied" pill shows the copy's first line for 2.5 s
(a tap hides it; a password manager's copy shows dots; nothing over the lock screen). The copy is cleared from the
clipboard and the keyboard's list an hour later, counting time asleep. Passwords stay out: browsers and GTK
do not copy from password fields, the keyboard does not learn words typed into them, and password manager copies are
neither kept nor shown. Details: docs/KEYBOARD.md.
Apps and the shell leave the success to that pill and do not toast "Copied" themselves (as Android 13 asks of
apps); they still say so when a copy fails. Copies the pill does not cover keep their own word: an image copied in
Photos, files copied in Files.
The agent's typing (it pastes, docs/AGENT-USE.md "Typing") shows no pill at all: agentd touches
`$XDG_RUNTIME_DIR/phone-agent-paste` around each paste and the server drops copy notices for 2.5 s after it
(`agentPasting` in shell/share.mjs); the agent's text goes out as `wl-copy --sensitive`, so the keyboard keeps it out of
its clipboard list.

## Test

- Shell: two scripts (not published; `t3.py` covers the Agents composer: long press, handle drag, Copy, Cut, Paste; chat
  transcript Copy and Select all). From the Mac: `tools/phone-ssh python3 /var/tmp/textedit/t3.py` under the lock.
- Clipboard keep: the maintainer's unpublished notes (copy with `wl-copy --foreground`, end it, `wl-paste` still gives it).
- By hand: `wl-paste -n` as the phone user shows what a paste would get.
