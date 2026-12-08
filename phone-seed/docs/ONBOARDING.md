# First run

One flow, one overlay, one progress bar: a release image's first-boot setup and the welcome tour are the same thing
(owner 2026-11-25: "make the Onboarding flow look nicer, more logical flow, everything streamlined and doesnt kick u out
to separate apps its all integrated"). Every step happens in the flow; nothing hands off to Settings, the App Store or
another window. The one exception is an AI service's own sign-in page in the browser, and the flow brings itself back
to the front when that sign-in ends.

Files: `shell/ui/welcome.js` (the pages, the frame, the modes; it replaced `ui/setup.js` and the old tour),
`shell/welcome.mjs` (`/api/welcome`: progress, the Get apps list and its installs), `shell/setup.mjs` (the first-boot
password helper client, docs/SECURITY.md "First boot"), `shell/ui/weirdfish.webp` (the mark), the "Welcome tour" row in
Settings > About (`settings.js`, `loadAbout`). Tests: `shell/test/welcome.test.mjs`.

## The flow

Sections are the progress bar's segments; a page shows only when it has something to do.

| Section | Page | Shows | Buttons |
|---|---|---|---|
| | password | First boot only, always first: the mark, "Welcome to Weirdfish", the password twice with a show/hide eye, live checks (8+ characters, both match). `POST /api/setup/password` | Continue (no skip). Never shown again: Back never returns to it |
| | hello | Development phone and replay only: the mark, an Experimental badge, a short intro; in the replay a note that the password was set at first setup and is changed in Settings > Security | Get started; Skip setup (ends the flow) |
| Security | pin | Passcode kinds (6 digits recommended, 4 digits, letters and numbers) as rows; the chosen kind opens Settings, Security's own pad (`passcode.js`) in the page: typed twice, a weak one warned and kept if typed again. Already set: "Your passcode is on" | Not now. Back (or the gesture) leaves the pad for the kinds |
| | finger | Only when `GET /api/fingerprints` says the reader works and a passcode exists (every image since 2026-11-27 has the backend; a phone without it skips the step cleanly). Settings, Security's enrol sheet, with the passcode typed on the PIN page (memory only). After a print is saved: "Fingerprint saved", the count, and an optional "Add another finger"; re-entry shows "Already set up" | Add a fingerprint; Not now. Once saved: Continue; Add another finger |
| Connectivity | wifi | Live list (`GET /api/wifi`, refreshed every 9 s): signal, lock, Saved; a secure network asks its password in its own row; Other network joins a hidden one (`/api/wifi/hidden`); Wi-Fi off has Turn on. "Looking for networks" and "Connecting to X" are neutral with a spinner; only failures are red. The open row keeps the typed password while it connects (fields locked, Join reads Connecting) and shows a wrong password right under the field | Continue (once connected); Skip for now |
| | location | First boot: Precise location and Wi-Fi positioning switches (`POST /api/location`, `/api/location/apps` builtins) | Use location; Not now (Back then Not now turns it off again) |
| | timezone | First boot: the zone the location suggests (the lookup Use location started, up to 10 s, asked again once), else the current one; search over tzdata; radio rows | Continue (`POST /api/time`: `{auto:true}` for the suggested zone) |
| Your agent | name | Two presets, Agent (picked) and Computer, then "Or type your own" and a field that holds only a name of your own; the live wake line "Say Hey <name>", the same checks as Settings (`nameProblem`, `GET /api/assistant/wake-check`) | Continue (`POST /api/name`); Skip |
| | agents | "Sign in to an AI": a card per agent `GET /api/agents` lists (logo, status). Sign in runs in the card (below); one not installed has Install (`POST /api/agents/install`, then straight on to its sign-in) | Continue (once one is signed in); Skip for now |
| | control | First boot (or a release phone that has it off): "Allow agents" (the agents' root rule) as four short bullets, the full warnings of Settings, Agents (`settings-agentsroot.js`) behind Learn more. Needs no credential while setup is fresh; later it takes the passcode typed on the PIN page, else asks the passcode (pad) or, with none, the password, in the page | Allow (`POST /api/agents/root`); Not now |
| Personalize | appearance | Dark / Light / All filter, curated theme tiles, accent swatches, applied live (`POST /api/appearance`) | Continue |
| | wallpaper | Mini lock-screen preview and the stock wallpapers (two rows of four, no "Theme" tile); a phone with no wallpaper yet opens on the first one, picked and set; More wallpapers adds the rest to the grid | Continue |
| | display | Preview card, Text size (90 to 150%), Display size, Bold text | Continue |
| Home screen | myapps | Icon grid of every app (the Home tiles' own art, `window.phoneHomeApps` in app.js): tap to keep it on Home or leave it in the App Library; Browser, Camera, Settings, Files, Phone, Messages, Photos carry a lock and always stay | Continue (one save) |
| | sites | The popular-sites picker (below): "Websites that open as web apps", a Web app badge on each row, search, category chips, Popular first, all unticked | "Add N sites" (installs in the background) or Continue; Skip |
| | getapps | "Linux apps from Flathub, the free app store for Linux", a Linux app badge on each row; a short list of phone-ready Flathub apps (`GET /api/welcome/apps`: Fractal, Tuba, Shortwave, Cozy, Wike, Errands, Authenticator, Mousai, Sudoku, Chess; icons from the local appstream cache, else drawn glyphs) with switches. Offline: a note and Connect to Wi-Fi, which opens the Wi-Fi page and comes back here | "Install N apps" (`POST /api/welcome {install}`) or Continue; Skip |
| | gestures | Six rows with small animated diagrams; the corner swipe for the agent has its switch (`POST /api/assistant/config {cornerSwipe}`) | Continue |
| | done | An animated check, "You're all set", a summary (Wi-Fi, Passcode, Agent, Look, sites added, apps installing) | Start using Weirdfish |

Copy (owner 2026-11-25): a title of 1 to 4 words, at most one short line under it, buttons of 1 to 3 words, a hint only
where a choice is unclear, warnings as short bullets. Detail sits behind "Learn more" (the location privacy note, the
agents' full warnings) or in Settings. Keep it that way when adding a page.

Popular sites (owner 2026-11-25: hundreds to pick from). The catalog is `phone-seed/sites/catalog.json`: about 400 sites
with a US lean, each `{id, name, url, cat, kw, scope?, themeColor?}`, 19 categories with a colour each, and a `popular`
list (the first view, 24). Entries that share a host (Google Docs, Sheets and Slides; Google Maps, Flights and Finance;
NYT, The Athletic and NYT Games; Xbox and Xbox Cloud Gaming) carry a `scope`, so links route to the right app. Six sites
keep a bundled folder (manifest + icon: gmail, google-maps, youtube, yt-music, instagram, x); no other logo ships.
- Picker (`welcome.js` `sites`): a sticky search ("Search 407 sites": name, host, keywords, category) and a row of chips
  (Popular, Selected · N once something is ticked, the categories, All). Rows render 40 at a time as the list scrolls.
  Each row shows a letter tile on the site's colour (else its category's); while the phone is online, rows that come on
  screen ask `POST /api/webapps/sites/icons` (24 at a time), which fetches each site's own icon once (the Add to Home
  inspect path: manifest, apple-touch-icon, favicon), caches it in `~/.local/share/phone/site-icons` (served at
  `/site-icons/`) and swaps it in. A site that answers with no icon is not asked again for a week.
- Install (`POST /api/webapps/sites {ids, background:true}`, `webapps.mjs addSite`): bundled sites as they are; the rest
  get a web app manifest with the cached icon, else one fetched then, else (offline) a generated letter icon, and the
  catalog's theme colour, else the site's. The flow goes on at once; the Home grid fills in as each batch lands.
- On its own: window event `phone-sites` or `POST /api/welcome {open:true, page:"sites"}` opens only the picker as an
  "Add sites" sheet (the arrow or Back closes it; nothing about the first run is saved). Settings or the Browser's menu
  can call it with one line; no button for it is added yet.

Agent sign-in, in the card, from the server's `login` events (`/api/agents/login`, `/login/input`, `/login/cancel`):
- `url`: the code (if the service uses one) in large type with Copy, "Open sign-in" (`POST /api/open`), and for a
  code sign-in a QR code of the page for another device ("Use another device"; only when the URL fits a QR code). The
  card says the owner comes right back. When the sign-in ends, the flow calls `POST /api/navigate {view:"home"}`,
  which brings the home screen (and the flow on it) to the front, and the card turns to Ready.
- `prompt`: a field (a secret one with the eye) and Continue. A key prompt that names where its key comes from
  ("Paste your OpenRouter API key (openrouter.ai/keys)") gets a "Get a key" button that opens that page; OpenCode Go
  always gets one (opencode.ai/auth), as its own prompt names no page. A prompt that comes back after a submit says the
  key or code did not work. A key is cleaned before it is used (`shell/agents.mjs` loginInput, `pair.mjs` cleanText):
  spaces, line breaks and invisible characters a copy brings (zero-width spaces, a BOM) are removed, so a key copied
  out of a wrapped page does not come back "invalid".
  Under a secret field, "Send it from another device" opens the pairing sheet (below): a fresh phone has nothing on
  its clipboard and no signed-in browser, so the key comes from a computer or another phone.
- `done`: Ready with the account, or a red line ("That sign-in didn't finish. Try again.") unless it was cancelled.

## The frame

- Header: Back (hidden where there is nowhere to go), the progress bar (one segment per section, filling page by page;
  `role=progressbar`, "Step N of M, <section>"), and Skip, which jumps to the summary. On first boot Skip shows from the
  agent section on (the security and connectivity pages need an answer, each has Not now); on a development phone and
  in the replay it shows on every page but hello and done.
- Back (the arrow or the system back gesture: app.js `goBack` asks `window.phoneLayerBack` first; `html.wl-open` keeps
  `#edge`/`#edge-r` above the overlay) returns to the page the owner came from, or a page's own inner step first (the
  pad, the password field). It never reaches the password page. While the flow is up the gesture never falls through.
- Pages slide in from the side they come from while the old one slides out; their content rises in with a short
  stagger; the done page draws its check. Reduce motion (`html[data-rm="1"]` or the media query) turns all of it into
  short fades. The footer stays put with its buttons; a fade above it shows when the page scrolls under it.
- Style: theme variables only (`--bg`, `--card`, `--surface-*`, `--border-*`, `--text*`, `--accent`, `--accent-text`,
  `--ok`, `--danger`, radii, `--elev`), `--u`/`--t` for size (titles capped at 140% text), `--kb` for the keyboard,
  `.st-btn`, `.st-input` and `.switch`. 44 px targets everywhere. No network calls: logos are the phone's own SVGs,
  Flathub icons come from the local appstream cache as data URLs.
- Busy buttons show a spinner and a word ("Saving", "Joining"); errors are one red line next to what failed.

## Modes and progress

- **firstboot**: a release image (`GET /api/setup` pending), or a first-boot run a reload interrupted
  (`/api/welcome` `setup.ran` and not done). All sections. The page saves where it is: `POST /api/welcome {page,
  setupStep}` (setupStep is the page's index in the flow; it marks the run as a first-boot one), so a reload comes back
  on that page (never the password once it is set). A saved step from the old setup.js (0 password .. 7 done) is
  mapped onto the new pages.
- **welcome**: a development phone's first run (`/api/welcome` `show`; no first-boot flag), saving `{page}` only. No
  password, location, time zone or control pages; the passcode page only when none is set.
- **replay**: Settings > About > Welcome tour (window event `phone-welcome`) or `POST /api/welcome {open:true}` (event
  `{type:"welcome", open:true}`). Starts at hello, saves nothing.
- **preview**: `POST /api/setup/preview {step: N}` (the Nth page the flow shows, 0 the password; `{step: -1}` closes
  it), a `setup-preview` event, or `#setup-preview` in the page URL. The first-boot pages over the running phone with
  no writes at all: every change only pretends, theme, wallpaper and text choices are not applied, sign-ins are
  simulated (a code for Codex, a key prompt for OpenRouter and OpenCode). A "Preview" label sits at the top.
- Finishing (Start using Weirdfish, Skip setup) sends `{setupDone:true}` on first boot, then `{done:true, how}`; it never
  opens by itself again. The overlay fades out over the home screen. The passcode held in memory for the fingerprint
  and control pages is dropped then.

## Server: `/api/welcome`

- `GET /api/welcome` -> `{ok, show, done, store, setup: {ran, step, done}, page, install}`.
- `POST {page, setupStep?, setupDone?}`, `{done:true, how}`, `{warm:true}` (fill Bazaar's catalog once online, sent when
  Wi-Fi joins, docs/APP-STORE.md), `{online:true, check?}`, `{open:true}`, `{install:[ids]}`.
- `GET /api/welcome/apps` -> `{ok, apps:[{id, name, blurb, glyph, installed, icon}], install}`.
- Installs: only ids from the list; user Flatpaks from Flathub (`flatpak install --user --noninteractive -y flathub
  <id>`), one after another, once the phone is online (checked every 10 s for up to 30 minutes), events
  `{type:"welcome-install", state, queue, current, done, failed}`, a `reload apps/` event and a notification at the end
  ("Your apps are ready" or which ones failed). The Home grid picks them up from the desktop index.
- State in `settings.json` `welcome` = `{done, at, how, setup: {step, done}, page}`. A phone that already has a Home
  layout when the module first runs counts as done (`existing`).

## Send a key to the phone

A fresh phone can't paste: nothing is on its clipboard and no browser is signed in. Typing a 60-character API key or an
80-character SSH public key on the touch keyboard is error-prone. One shared sheet (`shell/ui/pairsheet.js`, server side `shell/pair.mjs`) brings long text from a computer or another phone instead:

1. The owner taps "Send it from another device" (the agent key prompt in setup and in Settings, Agents) or "Send it from
   the computer" (Settings > Privacy > Diagnostics > SSH > Add a key).
2. The phone opens a pairing link and shows its QR code and short URL, `http://<phone>:7790/<CODE>` (Wi-Fi first; the
   USB cable's `http://172.16.42.1:7790/<CODE>` under it). The code is 6 characters without look-alikes (no 0/O, 1/I/L).
3. On the other device the page has one box and "Send to the phone". The text is cleaned for its kind (a key loses all
   whitespace and invisible characters; a public key is folded onto one line and a private key is refused).
4. The phone shows where it came from (the sender's address), a masked preview (`sk-a…9f3c`) and its length.
   "Use it" fills the field; the owner still taps Continue or Add. "Not mine" drops the text and makes a new code.

The rules, all in `pair.mjs`:
- Nothing listens until the sheet is open. Cancel, Use it, the phone locking, 10 minutes, 8 wrong codes or 20 sends
  close the link. Opening another sheet replaces it.
- It binds to the Wi-Fi, wired and USB link addresses only (`wl*`, `en*`, `eth*`, `usb*`; never cellular, Waydroid or a
  VPN) and answers private, link-local and loopback peers only.
- One code works for one text: a rejected text burns it. The code is compared in constant time; a code-shaped wrong path
  counts as a try, `/favicon.ico` and the like do not.
- The text lives in memory until accepted or rejected. It is never logged, saved or broadcast: the `pair` event has a
  masked preview, the length and the sender; the log has the kind, length and sender. Only the shell page gets the text,
  from `POST /api/pair/accept`; every `/api/pair` POST is the shell's only, and open and accept wait for the unlock.
- The sender's page has a `default-src 'none'` CSP, `no-store`, no script and no referrer.
- It is plain HTTP: someone sniffing the same Wi-Fi could read the text. The sheet says so; the USB cable avoids it.

In the setup preview (`POST /api/setup/preview`) the sheet opens no link: it shows a pretend one and a pretend key
arrives after 1.5 s.

## Test

- `node --test shell/test/welcome.test.mjs`: page and step saving, the apps list (local icons only), installs limited to
  the list, waiting for the network, run in order, done.
- Harness: `port/tools/harness/run --state welcome` (the replay: every page, Back by button and gesture, Skip, the name
  checks, the summary) and `--state firstboot` (the preview: every page, its title and progress, the walk with Back).
- `node --test shell/test/pair.test.mjs`: key, public key and text cleaning, previews, the allowed peers and links, codes, a
  full session on loopback (send, preview, accept once, nothing in the log or events), reject, wrong codes, the body cap.
- Harness `--state pair`: the sheet against the mock routes (QR and URLs, received, Not mine, Use it, Cancel) and setup
  preview's OpenCode key prompt (Send it from another device fills the field).
- Phone, without touching the owner's state: `POST /api/setup/preview {"step": N}` for each page, `{"step": -1}` to
  close. `POST /api/welcome {open:true}` opens the replay, which does apply what is chosen.
