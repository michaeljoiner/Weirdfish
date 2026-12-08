# GPS and location

The phone has one location engine: the modem's GNSS receiver, driven over QMI LOC by
`phone-locd`. It is on demand. While nothing asks for a location, no process runs, the modem
is off and the cost is zero.

## How it fits together

    app (browser, Weather, anything GeoClue)           phone-gnss, Settings > Location, /api/location
            |                                                      |
        geoclue  --reads NMEA-->  /run/phone-locd/nmea.sock   /run/phone-locd/ctl.sock
                                          \                       /
                                           phone-locd (root, socket activated)
                                                  |
                              phone-modem start/stop  +  QMI LOC over QRTR (service 16)

- `phone-locd` (`/usr/local/bin/phone-locd`, units `phone-locd.socket` and `phone-locd.service`)
  is started by systemd when something connects to one of the two sockets. The first client
  starts the modem, clears the engine lock, injects the time and XTRA orbits and starts a
  1 Hz session. About 20 s after the last client leaves it stops the session, parks the modem
  (`phone-modem stop`: low-power mode, still booted; only if it put it online) and exits. A modem
  that was shut down instead kept the phone out of deep sleep until a reboot (docs/POWER.md). QMI code: `/usr/local/lib/phone-loc/qmiloc.py`.
- GeoClue reads NMEA from `/run/phone-locd/nmea.sock` (`/etc/geoclue/conf.d/90-phone.conf`).
  GeoClue opens the socket only while an app asks for a location, so apps that use GeoClue
  (browsers, GNOME apps) wake the engine and release it again. GeoClue itself exits 60 s after
  the last client.
- `phone-location-agent` (user unit, `bin/phone-location-agent`) is GeoClue's authorization
  agent. Location off: no. Location on: it asks the phone server, which applies the app's permission
  (Permissions below) and shows the permission sheet the first time an app asks.
- "Where am I right now" for the shell (`here()` in `shell/location.mjs`, `GET /api/location/here`): answers at
  once from the best thing known, like iOS and Android do, and refines with the GPS in the background. Order: a
  GPS fix under 10 minutes old; a Wi-Fi position under 10 minutes old (only with Wi-Fi positioning on, below); the
  last known position (GPS or Wi-Fi, kept in `~/.local/share/phone/location-known.json`, so it survives reboots)
  while the phone is on the same network it was seen on (any age up to 30 days) or when it is under an hour old;
  on another network the last position still wins when the internet provider's guess is within 80 km of it; then
  the internet provider's guess (often the wrong town); then the main city of the phone's time zone (offline).
  Location off: nothing (no IP lookup either); Weather says Location is off and the status bar shows the first
  saved place. The IP guess is ipinfo.io, then wttr.in, both over HTTPS. The answer carries `source` (gps, wifi, last, ip, tz),
  `approx`, `accuracy_m`, `sameNet` and the town name.
- "The same network" is the default gateway's hardware address, read from `/proc/net/route` and `/proc/net/arp`
  (two file reads, no process, no polling). It is also the sign of a significant move: a new network means the
  phone may be somewhere else, so the next app open or unlock refreshes the position.
- Why Weather showed the wrong place on a cold start (fixed 2026-11-03): the last GPS fix counted only for 6 hours;
  after that the IP guess won (this connection's provider places it in Greenbrae), and the background GPS run
  (90 s) found nothing indoors. Settings > Location > Start test runs 420 s and did get a fix, which is why the
  test "fixed" Weather until the next time.
- Town names come offline from `shell/placename.mjs`: GeoNames cities1000 (every place with 1000 or more people,
  CC BY 4.0, https://www.geonames.org), trimmed to `shell/data/places.tsv.gz` (name, region, country, lat, lon,
  population; 2.4 MB). A position gets the place with the smallest distance relative to its size (radius 0.8 x
  square root of population in thousands, km), so the edge of a big town is not named after a small neighbour.
  Rebuild: download `cities1000.zip` and `admin1CodesASCII.txt` from https://download.geonames.org/export/dump/
  and trim them with the maintainer's script (`mkplaces.py`, not published yet) into `shell/data/places.tsv.gz`.
- Background GPS (`locate()` in location.mjs): one engine run until the first fix, 90 s at most when an app opens
  (at most once every 10 minutes, every 30 minutes where the GPS has missed twice in a row), 45 s at most on an
  unlock when the last position is over an hour old or the network changed (at most once an hour). Where it
  missed twice (indoors at home), unlock runs pause for that network for 12 hours. Never with the screen off,
  never while Location is off, nothing between runs. `server.mjs` passes every event to `location.observe()`.

## Permissions

Like iOS and Android (`shell/location-perm.mjs`). The first time an app wants the location the
phone shows a sheet over everything (`shell/ui/location-ask.js` on the overlay): Precise or Approximate, then
While using the app, Only this time, or Don't allow. The answer is kept per app in
`~/.local/share/phone/location-apps.json` and can be changed in Settings > Location > Apps (While using, Ask,
Never; Precise on or off). Only this time lasts while the app keeps using the location and ends 10 minutes after
its last use (an hour at most). An unanswered sheet closes after 44 s and the app is asked again next time.

- Built-in apps (Weather, Camera geotags) share one answer: Setup's Location step, or the first sheet one of
  them shows. Each can still be changed alone in Settings.
- System services follow the Location switch only, like iOS: the time zone, the status bar and lock screen
  temperature, the assistant's context line and agents' `get_location` (callers without an app).
- Sites in the phone browser: Chromium has no location provider here, so the browser extension replaces
  `navigator.geolocation` (`config/chromium-webapp/geo.js` in the page, `cs.js`, the worker `bg.js`) and asks
  `POST /api/location/web` with the site's origin, taken from Chromium, not from the page. Each site is its own
  app (`web:https://example.org`). `watchPosition` reads the phone's answer every 5 s while the page is visible.
  The shim applies at the browser's next start.
- GeoClue apps: `phone-location-agent` asks `POST /api/location/geoclue`; Approximate gives GeoClue's
  neighbourhood level. While using is not enforced for GeoClue apps (GeoClue asks once per client start).
- Approximate is the centre of a grid cell about 3 km across, with `accuracy_m` 3000 or more.
- The app behind a request: `/apps/<id>/` in the Referer, or the `X-Phone-App` header (Weather sends it). Google Maps is a website here (`web:https://www.google.com`) and is asked like any site.
- The status bar shows the location arrow while an app got a position in the last 10 s or the engine runs: the
  home page from `/api/status`, the native bar over apps from `$XDG_RUNTIME_DIR/phone-location`.

## Location on and off

Settings > Location, or `phone-gnss off` and `phone-gnss on`, or `POST /api/location {"enabled":false}`.
Off means: the engine refuses clients, the NMEA socket closes at once, the agent denies apps,
and GeoClue is masked and stopped (it also has Wi-Fi and IP sources, so apps get no location
service at all; on unmasks it). The mask lives in `/etc/systemd/system/geoclue.service`. The state is the file `/var/lib/phone-locd/disabled` (exists = off).

While some client wants a location, `GET /api/status` has `location.active: true`, the server
sends a `location` event and the status bar shows a pin icon.

## Privacy: Wi-Fi positioning (off by default)

GeoClue has a Wi-Fi source: it sends the names (BSSIDs) of nearby Wi-Fi networks to beacondb.net to
guess a position. It is off by default, so apps get GPS only and nothing leaves the phone. Settings >
Location > Wi-Fi positioning turns it on (it explains what is sent). Same from a shell:
`phone-gnss wifi on|off`, `POST /api/location {"wifi":true}`. The switch is the file
`/etc/geoclue/conf.d/91-phone-wifi.conf` (`[wifi] enable=true|false`), written by `phone-locd`, which also
stops GeoClue so the change applies at once. With it off, an app gets no position until the GPS has a
fix (10 to 20 s by a window, longer without sky). Wi-Fi positioning only helps indoors, and only in
places beacondb.net knows.

## Accuracy that GeoClue reports

GeoClue computes an app's accuracy from the HDOP field of the NMEA GGA sentence with a coarse table
(it said 0 to 3 m). `phone-locd` rewrites the HDOP of the GGA sentences it hands to GeoClue so GeoClue
reports the modem's own horizontal error estimate (`accuracy_m`). The modem's NMEA to other clients
(`phone-gnss --nmea`) is the same rewritten text. Calibration constant: `/var/lib/phone-locd/hdop_per_m`
(absent = 1.0). GeoClue's table is bucketed, not linear (measured 2026-10-17: HDOP 8 or less reads 1 m, 9 to 10 reads 50 m, 11 to 20 reads 100 m, 50 reads 300 m), so `phone-locd` maps the modem's error to the first covering bucket: up to 5 m gives HDOP 2, up to 50 m 9.5, up to 100 m 15, else 50.

## Photos and the Camera

Settings > Location > Geotag photos (off by default). While on, the Camera holds the GPS only while it
is open (the engine stops 20 s after the Camera closes) and each new photo gets GPS EXIF tags from a fix
younger than 2 minutes (`shell/geotag.mjs`, no re-encode; no tag when there is no fresh fix).
`POST /api/location {"geotag":true}`.

## Maps and Weather

Maps is the Google Maps web app (`apps/google-maps`, docs/APPS.md "Google Maps"). Its locate button asks Chromium for
the position, which the browser extension (config/chromium-webapp/cs.js) answers from this engine after the site's
permission check, so the GPS runs only while Google Maps asks for a fix. Weather's My Location page shows the town name
(the town, not "My Location") and a note on where the position came from: "Finding your location, N
satellites" while the GPS refines (the page follows it every 2 s while visible, up to 100 s, then reloads), "Wi-Fi
location, refining", "Last known location" (only when it may be out of date), "Approximate, from your internet
provider", or "Approximate, from your time zone". Weather opens on My Location while it may use the location (its "Use my current location" setting and the Weather permission; docs/APPS.md "Weather app"). A cold open paints the last My Location page from the app's own
storage before anything is fetched, and the server answers from the forecast on disk (under 3 hours old, marked
`refreshing`) while it fetches a new one; the page reloads it 2.5 s later. Opening Weather (or
Refresh) starts the background GPS when the last fix is over 10 minutes old. Places > "Update My Location from
GPS" forces a run (up to 75 s) and shows seconds and satellites. The status bar and lock screen temperature use the
same position (`nowTemp()` in weather.mjs, never starts the GPS), wttr.in by IP only when that fails.

## For agents and the voice assistant

Agents read the position the way they read the battery, through tools and context, with nothing special-cased:

- `get_location` (phone-tools, docs/TOOLS.md) returns what `here()` knows: coordinates, accuracy, `source`, `ageS`,
  town and region, `approx`, and `locationOff`. It never starts the GPS; `fresh: true` waits up to `waitSeconds`
  for a new fix first. Over HTTP: `GET /api/location/here` (and `POST /api/location/fix {wait}` for a fix).
- `lookup_place` geocodes a town name (the weather app's Open-Meteo lookup) or a position (the offline GeoNames
  names) and adds distance and compass direction from the phone. Businesses, streets and addresses are for web
  search with the coordinates.
- The voice assistant's context line (docs/ASSISTANT.md) carries the time zone and the coarse place from
  `here({cached: true})`: only what is already in memory or on disk, no GPS, no network, no coordinates. Location
  off is said as such, with the internet-provider guess labeled as a guess.
- Full chat turns in `~/phone` get no context line; AGENTS.md points them at the same tools.
- None of these routes is behind the lock guard (they put nothing on screen); a new agent turn still is
  (docs/SECURITY.md).

Why it was missing (2026-10-28): the tools covered the battery, apps, weather and the time, but nothing returned
the position, and the context line had the time without a zone and no place. The location stack itself was fine.

## Commands

    phone-gnss test [SECONDS]      the outdoor test, see below
    phone-gnss outdoor [SECONDS]   the whole outdoor test in one command: assisted cold start, then warm start;
                                   summary without coordinates, saved to /var/lib/phone-locd/outdoor-last.txt (run with sudo)
    phone-gnss [--once] [--timeout N] [--nmea]   JSON lines: fix, progress, sv, status, error
    phone-gnss state               engine state without starting it
    phone-gnss fix                 last saved fix (/var/lib/phone-locd/last.json)
    phone-gnss on | off            Location switch
    phone-gnss wifi on | off       GeoClue Wi-Fi positioning (default off)
    phone-gnss test --cold | --notime | --noxtra   start-up experiments: --cold forgets all assistance
                                   data and injects nothing; --notime and --noxtra skip one injection
    /usr/lib/geoclue-2.0/demos/where-am-i -a 8 -t 60    the GeoClue path end to end

`phone-gnss` needs no sudo and no `phone-modem start`; the engine does both. A `fix` line has
`lat, lon, accuracy_m, alt, speed_mps, satellites, time, ttff_s`.

## The outdoor test

Take the phone outside, clear sky, hold it still, then either tap Settings > Location > Start
test or run in a terminal (`ssh` or foot):

    phone-gnss test

It prints the engine steps, one line per 10 s with satellites tracked and in view, and ends with
`FIX: ... accuracy N m` plus `time to first fix: N s`, or with "no fix" after 420 s (pass another
limit in seconds as the argument). Send the owner's numbers (time to first fix, accuracy,
satellites) back to whoever maintains the phone. A cold start is the slow case; run it twice to
see a warm start.

## Assistance data

- Time: injected from the NTP-synced clock at every start.
- XTRA predicted orbits: Qualcomm's public files (`path1.xtracloud.net`, `xtrapath1.izatcloud.net`),
  the same servers the stock Android GPS config names (UNVERIFIED for this exact device: the stock
  config was not read). A plain download, no account, nothing about the phone is sent. Cached for a
  day in `/var/cache/phone-gnss`, fetched only when a session starts and the cache is stale.
- Measured 2026-10-17 indoors by a window (seconds from session start to first fix). The modem is
  parked, not off, between sessions and keeps its data, so ordinary starts take 2 to 5 s. After
  `phone-gnss test --delete` (forget everything, then inject time and XTRA as usual): 11 s and 31 s.
  Forget everything and inject only the time: 100 s and 143 s. Forget everything, inject nothing: 95 s,
  57 s (one run found nothing in 170 s). XTRA is what makes a cold start fast.
- Coarse position: at every session start `phone-locd` injects a rough position (QMI LOC INJECT_POSITION 0x39;
  TLV ids from libqmi's `qmi-service-loc.json`): a client's hint under 10 minutes old (the shell sends the
  Wi-Fi position or the last fix as `hint LAT LON ACC SRC` before `watch`), else the last saved fix with its
  uncertainty grown by 25 m per second of age (at most 300 km, none past 7 days). Kept in memory only.
  `phone-gnss test --nopos` skips it, for comparisons.
- Wi-Fi position for the shell (`here()`): with Wi-Fi positioning on, the shell sends up to 20 nearby access
  point IDs (no `_nomap` networks, no phone hotspots) to `https://api.beacondb.net/v1/geolocate` (free, no key,
  MLS-style API) and caches the answer for 10 minutes. GeoClue's own Wi-Fi source uses the same service.

## Cost

Measured numbers are in the maintainer's unpublished notes. Idle: nothing runs. Session: `phone-locd` uses
about 1% of one core and 30 MB; the modem draws extra current only while the session runs. On USB with other
lanes running (noisy): 564 mW without GPS, 930 mW during a session, 218 mW a minute after, so roughly 0.2 to
0.4 W extra while a session runs; no cleaner number yet. GeoClue gets about one update a second (30 updates in
25 s with `where-am-i`).

Measured 2026-11-03 (kernel #171, indoors near a window): Weather cold
open to the town on screen 255 to 528 ms (the old code took 8.8 s to answer with the wrong town when the last fix was
over 6 hours old); `GET /api/location/here` 5 to 10 ms; warm time to first fix 1.9, 2.0 and 2.9 s (modem out of park
included: 3.8 to 7.8 s wall); one unlock refresh ran the engine 8 s. The permission sheet appears 390 ms after an app
first asks. Screen off for an hour: see the log (nothing in this lane runs then).

## Not checked yet

Outdoor time to first fix and accuracy (low priority). The on-screen views (Settings > Location,
the Maps app of that time) and a geotagged photo were not checked on the phone because it was on the lock screen; the Camera
API refuses while the phone is locked. Geotag photos was switched on in settings during that lane's tests: turn it
off if the owner did not want it.

## Troubleshooting

- `phone-gnss state` shows `enabled` and `engine`.
- `journalctl -u phone-locd`, `journalctl -u geoclue`, `journalctl --user -u phone-location-agent`.
- GeoClue clients hang for 25 s and then time out: the agent is not running
  (`systemctl --user status phone-location-agent`).
- Engine "locked" (status 7): the modem boots with every client class locked; `phone-locd` clears
  it at each start. If it still happens, the modem restarted under the engine.
- Do not run another LOC client (an old `phone-gnss` copy, qmicli --loc) next to `phone-locd`.
