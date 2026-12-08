# Phone home screen (shell/ui)

Vanilla HTML/CSS/JS, no build step, no dependencies. Served on http://127.0.0.1:7777 and shown full screen in a WebKitGTK window (450x1005 CSS px, touch only).

## Files
- `shell/ui/index.html`: skeleton (status bar, pager, composer, transcript, app overlay, settings, switcher, lock).
- `shell/ui/style.css`: layout and look. Colors, fonts, radii only via variables.
- `shell/ui/app.js`: home logic (ES module, sections marked by comments): gestures, pager, session card, composer, switcher, lock, events.
- `shell/ui/chat.js`: the agent chat (threads, composer, session card, thread view, agent, model and chats sheets, markdown). Created by app.js with `createChat()`.
- `shell/ui/settings.js`: the Settings view (agents login, Wi-Fi, Bluetooth, display, battery, about).
- `shell/ui/overlay.html`, `overlay.css`, `overlay.js`: NOT part of the home page. Shown by `shell/phone-overlay.py` in a transparent layer-shell surface above every app: heads-up banners, notification center, control center (docs/SHELL.md).
- `shell/ui/trays.js`, `trays.css`: the home page's share of that: status bar hints, unread count, fallback pull-down.
- `theme/theme.css` (active theme), `theme/themes/*.css` + `index.json` (theme library), `theme/fonts.css` and `theme/fonts/` (Geist, Geist Mono).
- `theme/agents/<id>.svg`: agent logos, `fill="currentColor"`, inlined by app.js.
- `apps/<id>/manifest.json` + `index.html`: one folder per app.

## Screens and gestures (no nav buttons)
- Pager: [Apps][Main]. Main is first; swipe right for Apps.
- Home pill (bottom, 34 px zone): swipe up and hold (or drag over 180 px) opens the app switcher. A short flick up closes any open sheet or app.
- Left edge swipe (start x < 16, drag right > 80): back.
- Transcript sheet: drag the top bar down. Session card: tap the prompt for the transcript, swipe down on the header of a finished card to dismiss.
- Switcher: tap a card to focus, fling it up to close, swipe down or tap empty space to leave.
- Lock: swipe up. Popups (the composer's More menu): tap outside or swipe down.
- Top edge, pull down: left and middle open the notification center, the right third the control center.

## Theming and sizes
`theme/theme.css` is the ACTIVE theme: only `:root` variables, same format as the files in `theme/themes/`. The server copies a chosen theme over it and adds `--ui-scale` and `--text-scale` lines (never put those in a theme file). Fonts live in `theme/fonts.css` because theme.css gets replaced. Saving theme.css hot-swaps it. Other edits under shell/ui reload the page, deferred while a turn runs or the input is focused.

Variables: surfaces (`--bg --surface --surface-2 --surface-3 --card --border --border-2`), text (`--text --text-dim*  --text-label`), `--accent --accent-text --danger --ok`, tiles (`--tile-from --tile-to --tile-border`), status bar (`--bar-bg --bar-text --bar-text-dim`), shape (`--radius --radius-sm --radius-md --radius-lg --radius-card --radius-round --radius-pill`), type (`--font --font-mono --label-transform --label-tracking`), `--wallpaper`.

style.css sizes are `calc(Npx * var(--u))` (spacing, icons, touch targets) and `calc(Npx * var(--t))` (fonts), where `--u` is `--ui-scale` and `--t` is `--text-scale`.

## Make a theme
1. Copy `theme/themes/graphite.css` to `theme/themes/<id>.css`. Keep the header comment `/* name: ..., mode: dark|light, accent: #hex */` and edit the variables. Structure (square corners, mono font, uppercase labels) is also just variables, see bloomberg.css.
2. Add an entry to `theme/themes/index.json` (id, name, mode, accent, bg, surface, text, and a `terminal` palette with background, foreground, regular0-7, bright0-7). Keep it in sync with the CSS.
3. Apply it with `POST /api/appearance {"theme":"<id>"}` or ask the owner to pick it in Settings > Appearance.

## Adding an app
Copy `apps/notes/`. `manifest.json`: `{"name","icon" (emoji),"color","description"}`. `index.html` should link `/theme/fonts.css` and `/theme/theme.css`. It opens in an iframe at `/apps/<id>/index.html` and shows as an emoji in a gradient tile on the Apps page.

## Server API
- `GET /api/status`: time, battery, wifi, weather, modem, unseen, locked, agent (polled every 15 s). `POST /api/seen`.
- `GET /api/apps`, `GET /api/agents`, `POST /api/agent {id}`, `GET /api/history`.
- `GET /api/session`: live or last turn. `POST /api/chat {agent,prompt,fresh}`, `POST /api/steer {text}`, `POST /api/stop`.
- `GET /api/events` (one EventSource): `reload`, `turn`, `text`, `tool`, `error`, `done`, `queued`, `lock`, `unlock`, `login`.
- `POST /api/open {target: terminal|browser|files} | {url}`.
- Windows: `GET /api/windows`, `POST /api/windows/focus {id}`, `POST /api/windows/close {id}`.
- Agents login: `POST /api/agents/login|login/input|login/cancel|logout|install`. Progress arrives as `login` events (starting, url, prompt, output, done).
- Undo: `done` events carry `snapshot`; `GET /api/changes`, `POST /api/undo {turn,force?}`, event `undone`. UI: changes line on the session card, "Undo last change" in the Agents page's More menu, Settings > History.
- Appearance: `GET/POST /api/appearance` (`theme`, `display` small|default|large|larger, `text` 0.9|1|1.15|1.3, `accent`).
- Settings: `/api/wifi` (+ `/connect`, `/power`), `/api/bluetooth` (+ `/power /scan /connect /forget`), `/api/brightness`, `/api/display`, `/api/battery`, `/api/about`.

The composer draft is kept in localStorage under `draft`.
