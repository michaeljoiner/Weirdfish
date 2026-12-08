# Share: Quick Share, LocalSend and a browser link (and why not AirDrop)

The phone shares files over Wi-Fi three ways, all switched on together for 10 minutes:

- Quick Share (Google, formerly Nearby Share): Android phones see "ovaltine" in their share sheet.
- LocalSend (open protocol, free app for iPhone, Android, macOS, Windows, Linux): the phone shows
  up in the LocalSend app.
- Browser link: any phone with nothing installed (an iPhone in Safari) scans a QR code and gets a
  page to upload files to the phone and download files the owner offered.

All need the same Wi-Fi network, and the network must let devices see each other (guest and
hotel networks often do not). AirDrop does not work on this hardware (end of this file).

## Using it

- Turn on: control center, tap Share ("On, 10 min"), or the switch in the Share app. It turns
  off by itself after 10 minutes. Long press the tile: the Share app, with the QR code.
- Receive: a banner asks Accept or Decline (Quick Share also shows the PIN the Android phone
  shows). It declines by itself after 60 s. Images go to `~/Pictures`, videos to `~/Videos`,
  everything else to `~/Downloads`; a name that exists gets ` (1)`. A Quick Share link opens in
  the browser; text is copied and saved as `~/Downloads/Text from NAME.txt`.
- iPhone without an app: Share app, scan the QR code with the iPhone camera (or type the link),
  Choose photos or files, then Accept on this phone. Files offered from this phone are listed on
  the same page with Download buttons.
- iPhone or Mac with LocalSend: open LocalSend (keep it in the foreground on the iPhone), pick
  "ovaltine". To send to it from here: Share app or share sheet, pick the device marked LocalSend.
- Send from the Share app: pick photos or files, Send, then a device (Quick Share or LocalSend)
  or Browser link (shows the QR code; the files appear on the page for download). An Android
  receiver needs Quick Share set to Everyone and its screen on.
- Share sheet from anywhere: the system share sheet below (`~/phone/bin/share FILE...`,
  `POST /api/share/sheet`); its Quick Share target opens the Share app with the files selected and
  the device list open (`POST /api/share/nearby {"files":[...]}` goes there directly).
  `share/applications/phone-share.desktop` (linked into `~/.local/share/applications`, hidden
  from the grid) registers it for common file types, so Files (Nautilus) should offer "Share"
  under Open With. `gio mime image/jpeg` on the device lists `phone-share.desktop` (the file is
  `NoDisplay=false` so file managers show it; `HIDE_IDS` in `shell/webapps.mjs` keeps it off the Apps grid,
  `shell/defaults.mjs` skips it, and `~/.config/mimeapps.list` keeps the usual default apps so Share is
  never the default). The Camera app photo viewer has a Share button that calls `POST /api/share/sheet`.

## Share app details

- **Visibility.** The switch makes the phone visible to everyone nearby for 10 minutes, 30 minutes or 1 hour (the
  buttons under the switch; the daemon caps it at 60), then it turns itself off. There is no contacts-only mode:
  Quick Share's needs Google account certificates and LocalSend has no accounts, so there is nothing to filter on.
  Every transfer still needs an Accept.
- **Incoming request.** The card in the app lists the files (name, type, size) or the link or text, the sender's
  name and, for Quick Share, the PIN to compare; Accept or Decline. A picture preview is not possible before
  accepting: the sender does not send content until then. After Accept the card shows progress; when done, "Open".
- **Where files land.** Pictures in `~/Pictures` and videos in `~/Videos` (the Photos app's library), everything else in
  `~/Downloads` (Files; Photos also lists pictures in Downloads as an album). A name that exists gets ` (1)`.
- **History.** The app's Recent list keeps the last 100 transfers (received and sent, with the result, size and time;
  `~/.local/share/phone/share-history.json`). A received entry opens its file in Photos or Files; Clear forgets them.
- **Finding devices.** The device sheet says what it is doing: looking (spinner), found N, or nothing found with the
  likely reasons and a Look again button; an error such as Wi-Fi being off is shown instead of a silent empty list.
  Devices sent to before are listed first and marked "sent before".
- **Recent targets in the share sheet.** The last four devices sent to appear after Quick Share in the system share
  sheet for files; one tap scans for the device (up to 15 s) and sends.

## System share sheet (any app, the shell, agents)

One share sheet for the whole phone, like iOS and Android: a sheet slides up from the bottom over
whatever is on screen (it lives in the overlay page, `shell/ui/capture.js`), with a preview of what is
shared and a row of targets. It costs nothing while closed (no process, no timer).

Call it:

    POST /api/share/sheet  {"files": ["/abs/path", ...]}            # one or more files
    POST /api/share/sheet  {"text": "some text"}                    # plain text
    POST /api/share/sheet  {"url": "https://...", "title": "Page"}  # a link (title optional)
      optional in all: "title" (shown in the sheet), "from" (the caller's app id, for the journal)
      -> {ok: true, id}  or  {ok: false, error}   (files must exist; text up to 100 000 chars)

    ~/phone/bin/share FILE...            # same, from scripts and agents
    ~/phone/bin/share --text "TEXT"      # or text on stdin: echo hi | share --text -
    ~/phone/bin/share --url URL [--title T]

- From a page served by the shell (apps under `apps/`, the home and overlay pages): same origin, so
  `fetch("/api/share/sheet", {method: "POST", headers: {"Content-Type": "application/json"},
  body: JSON.stringify({text})})`.
- From the browser and other programs (the textedit lane's selection menu, `config/chromium-webapp/bar.py`):
  POST from the native side (Python `urllib`, `curl`), never from a web page: the server refuses
  state-changing requests that carry a foreign `Origin` header.
- The phone answers 423 while locked (the sheet would show over the lock screen).

Targets, in order (a target shows only when it fits what is shared):

| Target | For | What it does |
|---|---|---|
| Quick Share | files | The Share app with the files selected and nearby devices listed (Quick Share, LocalSend, browser link) |
| Copy | all | Wayland clipboard: one image as `image/png` or `image/jpeg`, other files as a `text/uri-list`, text and links as text |
| Save to Photos | images, videos | Copy into `~/Pictures` or `~/Videos` (the Camera gallery shows them) |
| Save to Files | all | Copy into `~/Downloads` (text becomes `Shared text <time>.txt`) |
| Ask agent | all | Agents app: its composer gets the text, the link, or the file paths (agents read files by path) |
| Open in ... | files, links | Apps registered for the file's type (`gio mime`), the Browser for links; up to 4 apps |
| Web apps | text, links | Compose in a web app through its public share link: X (`x.com/intent/post`), WhatsApp (`wa.me`), Telegram (`t.me/share`), Reddit (`reddit.com/submit`), Email (`mailto:`) |

Routes behind the sheet (the sheet page calls them, scripts may too):

    GET  /api/share/sheet/current           -> {ok, id, files:[{path, name, mime, size}], text, url, title, at} (last 2 min)
    GET  /api/share/targets?id=ID            -> {ok, targets:[{id, label, icon, kind}]}
    POST /api/share/do {id, target}          -> {ok, message?}   runs one target (ids from /targets)
    POST /api/share/nearby {files}           -> {ok}  the Share app with these files (the old sheet)

xdg-desktop-portal has no share interface (there is no `org.freedesktop.portal.Share`), so native
apps reach the sheet through `bin/share` or the `phone-share.desktop` "Open With" entry, which now
opens this sheet.

## phone-share (scripts and agents)

    phone-share                       # open the Share app
    phone-share FILE...               # share sheet with these files
    phone-share --on [MINUTES]        # visible, prints the browser link
    phone-share --off
    phone-share --list [SECONDS]      # nearby devices: id, kind, name
    phone-share --to NAME FILE...     # send to the device whose name contains NAME, wait for the result
    phone-share --link FILE...        # offer files on the browser page, print the link
    phone-share --status              # JSON state

## Battery

Nothing runs while it is off: no process, no socket, no mDNS record, no Bluetooth advertising,
no UDP or HTTP port. The user unit `phone-share` starts only when sharing or a scan is turned on
and exits 3 s after the last of: sharing off, scan over (60 to 90 s), transfer done. Check:

    systemctl --user is-active phone-share      # inactive while off
    pgrep -fa 'share/daemon|ble-adv|avahi-publish|avahi-browse'   # nothing while off
    ss -ltnu | grep -E '5331[78]'               # nothing while off
    sudo btmgmt advinfo | tail -1               # "Instances list with 0 items" while off

Measured 2026-10-16 after every test round: unit inactive, 0 processes, no control socket, no
`ovaltine` record in `avahi-browse -rt _FC9F5ED42C8A._tcp`, ports 53317 and 53318 closed, 0
advertising instances in the controller. A visible round with a 3 MB Quick Share receive cost
1.3 s of CPU over 18 s; a scan plus a 1.5 MB send 1.1 s over 13 s (unit summary in
`journalctl --user -u phone-share`). While visible the daemon sleeps in its event loop: the
only timers are the 10 s Quick Share keep-alive during a transfer and two LocalSend
announcements when it starts. `bluetoothctl show` may say `ActiveInstances: 0x01` after a failed
early test; that is bluetoothd's own count, the controller has no instance (btmgmt above).

## Pieces

| Piece | File | Role |
|---|---|---|
| Daemon | `share/daemon.mjs`, unit `systemd/phone-share.service` | Lifetime, prompts (`bin/notify --wait`), files, notifications (app "Share", desktop entry `phone-share`), control socket `$XDG_RUNTIME_DIR/phone-share.sock` |
| Quick Share | `share/nearby.mjs`, `share/proto.mjs` | UKEY2, encryption, payloads; port of NearDrop (public domain). mDNS through `avahi-publish` / `avahi-browse` |
| BLE wake-up | `share/ble-adv.py` | While scanning: the broadcast (UUID 0xFE2C) that makes Android publish its mDNS record. Powers Bluetooth on for the scan if it was off, and off again after |
| LocalSend | `share/localsend.mjs` | Protocol v2: multicast 224.0.0.167:53317, HTTPS on 53317 with mutual TLS. Certificate in `~/.local/share/phone/share/` (made once with openssl) |
| Browser page | `share/drop.mjs` | Plain HTTP on 53318, every path behind a random token that changes each time sharing turns on; wrong tokens get 404 and an IP is ignored after 20 |
| Routes | `shell/share.mjs` | `/api/share/*` (docs/API.md); starts the unit on demand; the system share sheet's targets |
| Share sheet | `shell/ui/capture.js`, `capture.css` | The system share sheet and the screenshot thumbnail, on the overlay page |
| Tile | `shell/ui/share-cc.js` | Control center tile "Share" |
| App | `apps/share/` | Switch, QR code and link, transfers (Accept, Decline, Cancel), file picker, device list, share sheet |
| CLI | `bin/phone-share`, `bin/share` | Above |

Settings file (optional): `~/.local/share/phone/share.json`, `{"name": "ovaltine", "port": 0}`.
`name` is what other devices show (default: the hostname). `port` is the Quick Share TCP port
(0 picks a free one).

## Security

- Wi-Fi only: the Quick Share, LocalSend and browser servers listen on the Wi-Fi address
  (`wlp1s0`), not on `usb0` or Waydroid's bridge; sharing refuses to turn on without Wi-Fi. The
  LocalSend multicast socket has to bind 0.0.0.0 (a unicast bind gets no group traffic on Linux),
  so it drops packets that do not come from the Wi-Fi subnet. `avahi-publish` announces the Quick
  Share record on every interface avahi uses; on the others nothing listens.
- Nothing is saved without the owner's Accept. One prompt per sender at a time; after a Decline
  the same sender is ignored for 10 s. Prompts time out after 60 s.
- Quick Share: before Accept a peer can make the daemon hold at most 5 MB of payload data and 16
  open payloads per connection, 4 connections at once; at most 500 files per share. A file may
  never grow past its announced size (LocalSend and the browser page too, also when 0 is
  announced), and the free-space check uses the announced sizes.
- LocalSend: every HTTPS request to a device is pinned to the certificate fingerprint it
  announced (no reused connections); requests from it are trusted by the fingerprint of its TLS
  client certificate. A UDP announcement (unverified) can add a device but never move a known one
  to another address. At most 64 devices; /register replies at most once per sender every 5 s,
  4 at a time.
- Browser page: random 8 character token in every path, new each time sharing turns on; wrong
  tokens get 404 and an address is ignored after 20 of them. Plain HTTP (see Limits). A second
  upload to a slot that is being written gets 409 and leaves the file alone.
- Turning sharing off stops discovery and new requests at once; a transfer already running
  finishes (for at most 30 minutes), then everything closes.
- Sender and file names reach the prompt as plain arguments after `--` (a name like `-r5` is
  shown, not parsed); file names are cut to 200 bytes of UTF-8.
- The unit runs with `MemoryMax=256M`, `TasksMax=64`, `NoNewPrivileges` and a 160 MB V8 heap.
- Checks: `port/share/test/security-test.mjs` (on the Mac) and `phone-security-test.sh`.

## Limits

- Wi-Fi LAN only. No Wi-Fi Direct, hotspot or Bluetooth transfer (true for every open Quick
  Share implementation). Quick Share visibility is "Everyone" only; contacts mode needs Google.
- Android does not always publish its mDNS record even in Everyone mode. If it does not show up
  when sending, open Quick Share on it and keep its screen on.
- LocalSend on iPhone receives and announces only while the app is open in the foreground.
- The browser page is plain HTTP on the local network (browsers refuse self-signed HTTPS). The
  token keeps other devices out, but the traffic is not encrypted; use LocalSend or Quick Share
  for anything private.
- Wi-Fi credential shares (Quick Share) are declined.

## AirDrop

Not possible on this phone. AirDrop runs over AWDL, Apple's peer to peer Wi-Fi. The open Linux
implementation (OWL, used by OpenDrop) needs a Wi-Fi chip in monitor mode with frame injection,
and the WCN6855 driver (ath11k) has no monitor mode (`iw list`; `supports_monitor = false` in
`drivers/net/wireless/ath/ath11k/core.c`). iPhones also allow "Everyone" for only 10 minutes at a
time. For iPhones use LocalSend or the browser link. Research and sources: `port/share/RESEARCH.md`
in the port repo.
