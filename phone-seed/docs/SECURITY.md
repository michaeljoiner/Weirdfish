# Security: lock, PIN, fingerprints, encryption

What protects the phone, how it is built, what is open. Code: `shell/phone-locker.py`, `shell/ui/lock.html` and
`lock.js`, `shell/lockpin.mjs`, `shell/fprint.mjs`, `shell/fprint-helper.py`, and the root side
`usr/local/sbin/phone-pin` with `etc/pam.d/phone-lock`, plus `usr/local/sbin/fpjvd` (all under `port/rootfs/overlay`).

## The lock is a Wayland session lock

Before 2026-10-27 the lock screen was a `<section id="lock">` in the home page. It was an overlay: any app that
mapped a window above the home window, a crash of the page, or a stray touch on a native layer (nav pill, edge
strips) could get past it, and the server only refused API calls.

Now locking takes `ext-session-lock-v1` (Hyprland supports it). `phone-locker` (user unit, `systemd/phone-locker.service`)
holds the lock and shows `http://127.0.0.1:7777/lock.html` on the lock surface. While the lock is held Hyprland
draws nothing else and sends input to nothing else: no app, no layer surface (nav pill, edge strips, trays,
keyboard), no notification banner. A crashed locker leaves the session locked (Hyprland keeps it and shows its own
lock-lost screen); the unit restarts and the new locker takes the lock over.

Taking over (2026-11-03): `misc.allow_session_lock_restore` is false in `hypr/hyprland.lua`. While it was
true, Hyprland gave the session lock to any new lock client even while the locker held it, so any Wayland client
(sandboxed apps too) could lock and unlock at once; a 30-line client did it 4 times out of 4. Now a second client
gets a protocol error and is disconnected. The locker's own restart after a crash gets the same refusal, leaves
`$XDG_RUNTIME_DIR/phone-locker-retry` behind, and the next start (systemd, a second later) turns the option on for
its own lock request only and off again as soon as it has the lock ("lock takeover allowed ... session locked
(taken over) ... lock takeover off" in the journal). A takeover takes about 2 s after a crash. Checked on the
phone: flag removed, SIGTERM, SIGUSR1, SIGKILL, flag removed plus SIGKILL, and SIGKILL followed at once by an
unlocking client all leave the session locked.

Not covered: code that runs as the owner's user outside a sandbox can still turn the option on through Hyprland's
own socket (`hyprctl`) and take the lock, or read the owner's files directly. The lock keeps out a person holding
the phone and sandboxed apps, not the owner's own programs. Putting the locker under its own user is the way to
close that; see "Physical and development access" for the USB root shell, which matters more today.

Flow:

1. Power key, screen timeout, `POST /api/lock` or `navigate {view:"lock"}`: the server writes the flag file
   `$XDG_RUNTIME_DIR/phone-locked` and starts `phone-locker`. The flag is the lock's state.
2. The locker takes the session lock and loads lock.html (clock, notifications, alarm card, media, charge line, the
   always-on view, swipe up, keypad). Same markup and CSS as the old overlay. A live wallpaper shows the theme
   background there (its still frame lives in the home page).
3. Unlock: swipe up, then the PIN keypad when a PIN is set. The page sends `POST /api/seen {pin}`; the server
   checks the PIN through PAM; on yes it removes the flag, the page fades out and the locker releases the lock. The
   locker releases only when the server confirms it (`GET /api/status`, `locked: false`): the flag going away, the
   page's message and SIGTERM or SIGINT are only the moments it asks. A flag removed by some other process is put
   back, a signal while the server says locked ends the locker without releasing (the unit restarts it, and every
   `POST /api/lock` starts it again), and a server that does not answer keeps the lock (since 2026-10-31; before,
   `rm` of the flag or `kill` of the locker unlocked). A restarted locker that finds no flag still locks unless the
   server says unlocked (2026-11-03; before, the flag removed and the locker killed left the session locked with no
   lock screen on it). The flag is watched with inotify, not polled.
4. The home page keeps its own `#lock` behind the session lock as before (its timing handshakes with `bin/power-key`
   and `bin/aod` still work); it is never visible while the locker runs.

With a PIN set the session starts locked: `hypr/hyprland.lua` creates the flag and starts the locker at
`hyprland.start`, before `phone-server` and `phone-shell`. Without a PIN a boot starts unlocked as before and the
first lock uses the session lock.

If the locker cannot start (the compositor refuses, the unit fails) the phone is not locked: the old overlay in the
home page is still the fallback and PIN checks still go through the server. If the page of the locker is broken
the unit keeps the session locked; the way out is below.

## PIN: a separate PAM-checked secret

Decision: the PIN is **not** the phone user's Unix password. It is the password of a system account `phonepin` (no
shell, no home, locked until a PIN is set, `etc/sysusers.d/phone-pin.conf`), stored in `/etc/shadow` as a yescrypt
hash by `chpasswd` and checked by `pam_unix` through the PAM service `phone-lock` (`etc/pam.d/phone-lock`).
`phone-pin` (root, run per request by `phone-pin.socket`, `/run/phone-pin.sock`, the phone user's group) is the only thing that
talks to PAM; it keeps no hash of its own, only counters and times in `/home/.phone-lock/state.json` (root only; see "State outside rollbacks" below), with the world-readable `pin-set` flag in `/var/lib/phone-lock`.
`phone-server` asks it over the socket (`shell/lockpin.mjs`). The home page and the lock page never see a hash.

Why not the Unix password:

| | Separate `phonepin` (chosen) | the phone user's Unix password |
|---|---|---|
| Setting the PIN from Settings | works: the helper runs as root | needs the current password, which the UI does not have; `passwd` as the phone user asks for it |
| PIN is 4 to 6 digits | fine, it guards the screen | a 6 digit password for a login that `su`, `sudo` and a keyring use |
| Owner's sudo (password) and `phone-sudo` for the agents | untouched | `sudo` would take the PIN: weak, and it would break whenever the PIN changed |
| Agents | `sudo phone-pin clear` can reset the PIN (they are root-equivalent on the phone anyway) | same |
| Fingerprints later | `pam_fprintd` in its own service (`phone-lock-fingerprint`) | `pam_fprintd` would also unlock sudo |
| Attack on a stolen phone | a 4 to 6 digit PIN is guessable offline from `/etc/shadow` once the disk is read: only storage encryption fixes that (below) | the same, with a stronger password |

Stacking for fingerprints: `phone-lock` is PIN only (`pam_unix`), so a wrong PIN never waits for a finger.
`phone-lock-fingerprint` holds `pam_fprintd` and is used by the fingerprint path; `fprintd` can also be called
directly (shell/fprint.mjs). Both services share the policy in `phone-pin`.

Since 2026-11-04 it is a passcode of one of three kinds, chosen in Settings > Security: 6 digits (the
default), 4 digits, or letters and numbers (4 to 64 printable ASCII). The keypad submits at the last digit (the server
reports `pin.kind` and `pin.len`); the letter keyboard submits with its arrow key. Both are drawn by the page
(`ui/passcode.js`), never by the OSK. An eye beside the dots shows what was typed until the entry empties (the
same eye, `ui/pwfield.js`, is on every password field; both are on the mods deny list). The details are in
"Passcode: as built" below.

### Wrong PINs

`phone-pin` counts consecutive wrong passcodes and keeps the count across restarts, reboots and boot rollbacks (its state
is in `/home/.phone-lock`, below). The first four cost nothing, then the wait before the next try is 30 s, 1 min, 2 min,
5 min, 10 min, 15 min, 30 min, and 1 hour from the 16th on (HTTP 429 with `retryMs`; the keypad shows "Try again in
..." with a bar that runs down). A right passcode resets it. Every check counts, including the ones in Settings; an
empty try (a swipe with nothing typed) does not. A failure is written before PAM runs, and waits run on the boot clock.

### Lock policy

`phone-pin` decides `strong`, why the PIN (not a biometric) is needed now:

| Reason | Rule |
|---|---|
| `boot` | after every boot (the boot id differs from the one at the last PIN entry) |
| `72h` | 72 hours since the last PIN entry |
| `4h` | 4 hours since any unlock |
| `biometric` | 5 failed fingerprint tries since the last PIN entry |

With no enrolled fingerprint every unlock needs the PIN anyway. Always the PIN, whatever the policy says: adding or removing
fingerprints, changing or removing the PIN, changing security settings (hide notification content), turning
security off (removing the PIN). Settings asks for it and the server checks it again on each request. The power key and
the screen timeout lock as before.

Hide notification content (Settings > Security > Lock screen): the lock screen shows the app name and "Notification"
for every item. Per-app "Show on lock screen" in Settings > Notifications still applies.

## What the API allows while locked

The server (`127.0.0.1:7777` only; `ss -ltn` shows 7777 and the agent server 4097 on 127.0.0.1) refuses the routes
that open or show anything with 423 (list in docs/API.md, "Lock screen"). Reads (GET) work while locked.
No new agent work starts on a locked phone (2026-10-27): `POST /api/chat`, `/api/steer` and
`/api/assistant/task` answer 423. A turn that was running when the phone locked goes on (a long turn keeps going
with the screen off), and so do messages queued before the lock.
The voice assistant still listens on a locked phone (wake word while charging, the power key) but answers only
what Android's does without an unlock: time, date, battery, weather, timers, alarms, flashlight, Do Not Disturb,
volume, brightness, mute. Anything else, the agent brain included, gets "Unlock the phone first, then ask again."
Calls (docs/CALLS.md): the lock screen shows a ringing call full screen and a running call as a card, and only the call
routes act there (`/api/calls/answer`, `decline`, `hangup`, `mute`, `hold`, `dtmf`, `route`); placing a call, opening the
Phone app or the calling app, and changing the call history or favorites answer 423. During an earpiece call the
proximity sensor locks the phone at the ear (the call card needs no PIN), so a cheek cannot press anything.
Corner shortcuts (boards #59): the lock page has two shortcut corners at the bottom, level with
the fingerprint sensor. Both start empty and draw nothing; the owner picks each one (Flashlight when the phone has a flash
LED, Camera, Ask <agent name>, or None) in the lock screen editor below. The choice is `appearance.lockCorners`
(docs/API.md). A shortcut needs a touch and hold (380 ms) and
acts as the finger lifts. The flashlight is `POST /api/controls/flashlight`, which works while locked. The voice shortcut starts the assistant, which
keeps to its locked-phone limits. The camera shortcut does not open a camera on a locked phone:
it asks for the passcode or a finger, as a swipe up does, and the page asks for Camera (`POST /api/navigate`) only after
the server has unlocked. A locked camera that shoots without the passcode and shows only that session's photos is
built in the seed on 2026-11-07 (section "Locked camera" below) but not wired yet, so until then
`/api/camera/*` stays refused while locked and the button falls back to the passcode.
Lock screen editor (`shell/ui/lockedit.js`): touching and holding anywhere on the lock (550 ms, not on a card,
the music card or a shortcut) shrinks it into a live preview where the owner changes the clock style, colour, weight and
position, the widget row (date, weather, battery, next alarm) and the corner shortcuts. Nothing is saved until Done, and
Done asks for the passcode: the server takes a change to any `lock*` appearance key on a locked phone only with `{pin}`
in the same request, checked by PAM with the same growing waits as an unlock, and the phone stays locked (an app or an
agent cannot restyle the lock screen or swap its shortcuts while it is locked). Cancel, the power key, the screen going
off or an unlock puts the saved look back. Wallpaper goes to Settings > Wallpaper only after an unlock.
`phone-sudo` refuses `phone-pin` (all but `status`) while the session is locked, `passwd` and `usermod` on
`phonepin`, and writes to `/var/lib/phone-lock`; root over SSH keeps the recovery path below.
What can reach `127.0.0.1:7777`: anything running as the phone user, including the browser's pages (the server refuses
foreign Origin and Host headers), and sandboxed apps that share the network (Flatpak). The server makes a per-boot
token (docs/API.md "Token") that only processes able to read `$XDG_RUNTIME_DIR` have; since 2026-11-03 it is
required for every `/api/*` route and the switcher's `/thumbs/` (401 without it; `PHONE_API_AUTH=log` on
phone-server brings back the old logging-only mode). Removing the lock flag or killing the locker no longer
unlocks (above), but code running as the owner can still do what the owner can (call `POST /api/seen` with the PIN it
read from the owner, change ~/phone); the lock keeps out a person holding the phone, not code already running as the
owner.

Settings routes that change security need the PIN in the request: `/api/security/pin`, `/api/security/settings`,
`/api/fingerprints/enroll|rename|delete`.

## Physical and development access (documented, unchanged)

- **USB rescue shell**: holding Volume Down at power-on keeps the initramfs and opens a USB serial shell and
  telnet. Volume Up at power-on rolls back to the last healthy snapshot. Anyone with the phone in hand can use
  them. The root filesystem is not encrypted, so they give full access to the data. Phase 3 below addresses it.
- **SSH**: port 22 on all interfaces (USB and Wi-Fi), key only (`PasswordAuthentication no`, root by key only,
  `/etc/ssh/sshd_config.d/10-ovaltine.conf`). Whoever holds the Mac's key has root.
- Debug tools (`phone-touch`, `grim`, the harness) need the Wayland session; under the session lock they cannot
  reach other surfaces either.

## First boot of a release image (2026-11-01)

A development image (this phone) keeps what is described above: root and the phone user with the password `ovaltine`, the
development SSH key, a root autologin on the USB serial console. A release image (`rootfs/release.sh --build`,
`RELEASE=1` in `rootfs/build-rootfs.sh`) runs `rootfs/release-credentials.sh` on its tree instead:

- root and the phone user have locked passwords (no password works). greetd's autologin needs none, so the phone still
  starts into its session. root stays locked for good: the owner uses sudo.
- the USB serial console (ttyGS0) gets a login prompt instead of a root autologin.
- sshd is key only and enabled only when the build was given the owner's key (`OWNER_SSH_PUBKEY`); without one it is
  off. The development key is refused by the build.
- `/var/lib/phone-setup/pending` exists and `phone-setup.socket` is enabled. The home page (`ui/welcome.js`, the first
  run, docs/ONBOARDING.md) sees the flag (`GET /api/setup`) and covers everything with a Welcome screen: the owner chooses the password (twice, at
  least 8 characters, no default), the server passes it to `phone-setup` (root, one request per connection on
  `/run/phone-setup.sock`, the phone user's group, peer must be the phone user or root), which runs `chpasswd` for the phone user and removes
  the flag. A second request is refused (`done`): from then on `passwd` changes it, with the current password. The
  next screen offers a lock screen PIN (Settings > Security, the separate `phonepin` secret above).
- The API token is made on the phone at every boot (`$XDG_RUNTIME_DIR/phone-api-token`), so nothing
  device-specific ships; the script checks that no token file is in the tree.

Who can set the first password: anything running as the phone user while the flag exists (the page, or an agent through the
API). That is the owner's own session on a phone just flashed; the agents are root-equivalent anyway (phone-sudo).
Physical access (the initramfs rescue shell) is unchanged and still gives full access until data at rest is
encrypted (Phase 3).

Setup is the first part of one first-run flow (2026-11-25, docs/ONBOARDING.md): password, lock screen passcode,
fingerprint, Wi-Fi, location, time zone, then the agent pages, among them "Allow agents" (turns the root rule on, #242:
four short bullets, the full warning behind Learn more), personalisation, Home screen and a summary, with Back and one
progress bar. The password page is always first and never shown again; Back never returns to it. Where the flow is lives
on the server (`/api/welcome` `page`, `setup`), so a reload resumes there. PIN and fingerprint run the real thing in the
flow: the PIN with Settings, Security's passcode pad (`passcode.js`: kind, strength, typed twice,
`POST /api/security/pin {action:"set"}`), the fingerprint with its enrol sheet (`settings-fingerprints.js`
`enrollSheet`), which gets the PIN typed on the page before (held in the page's memory until the flow closes, never
stored or logged; a PIN set earlier is asked once with `/api/security/verify`). The same in-memory PIN lets "Allow
agents" pass the helper's check when setup is no longer fresh; without it the page asks for the passcode (or, with none,
the password) in place. Without a working reader (`GET /api/fingerprints` `available:false`: the emulator, an image
built before 2026-11-27 without the backend, or a phone whose odm had no trusted app) the fingerprint page is left out; without a PIN too. To walk the flow on a dev phone
without changing anything: `POST /api/setup/preview` (body `{"step": N}`, the Nth page shown; `{"step": -1}` closes it),
or `#setup-preview` in the page URL. Preview writes nothing. Harness shots: `--state firstboot`.

## Factory reset (2026-11-01)

Settings > Reset erases the phone: / and /home go back to the `factory` snapshots `firstboot.sh` took, every later
snapshot is deleted, and what the snapshots never held (the paths in `/etc/snapper/filters`: Wi-Fi and Bluetooth
state, logs, the agents' logins, `~/.local/share/phone`, caches) is cleared. The phone then restarts into the
first-boot setup of a release image (its password flag is part of the factory snapshot).

- Who may: the agents run as the phone user and can reach the API and the helper's socket, so being in the session is not
  enough. `phone-setup` (root) asks for the lock screen PIN when one is set (checked by `phone-pin` through its own
  socket, with its rate limit) and else for the owner's password (pam_unix, PAM service `phone-lock`), with 3 free
  tries and then waits of 30 s growing to 15 min (`/var/lib/phone-setup/reset-auth.json`, root only). The page asks
  twice: the plan (Cancel or Continue), then the credential and a second tap.
- How: `phone-setup` writes `/var/lib/phone-setup/factory-reset` (root, 0600) and restarts the phone 3 s later.
  `phone-factory-reset.service` runs only when that flag exists, after the file systems and before NetworkManager,
  Bluetooth, sshd, greetd and firstboot. It removes the flag first (a failure half way gives a normal boot, never a
  reset loop), clears the state above, empties the journal, runs `snapper undochange` for /home and / to the factory
  snapshots, deletes the later snapshots and restarts. A rollback also takes / back to the factory image: software
  installed or updated since goes back with it.
- Dry run: `GET /api/system/reset` (the plan) or `sudo phone-setup reset-plan` (the plan with the number of changed
  paths; about a minute). On the development phone (2026-11-01): 152900 paths in /home and 124488 in / to roll back,
  99 snapshots to delete. The reset itself was never run on it; it needs a release image or a spare phone.
- Time zone (same helper, no credential): `timedatectl set-timezone` for a zone from tzdata's list only.

## Agents' root: off until the owner turns Agents on (2026-11-20)

Written on the Mac and covered by tests there; not yet tried on a phone (the first release build, is the test).

The agents reach root through `/etc/sudoers.d/20-phone-agents`: the session user may run `phone-sudo`, `phone-snap`
without a password. `phone-sudo` is a deny list against mistakes and injected commands, not a
sandbox, so that rule makes every program running as the owner root-equivalent (T7). On the owner's development phone
that is a known choice. On a release image it is the new owner's choice:

- A release image ships without the rule. `rootfs/build-rootfs.sh` removes it from the release tree, keeps a copy
  in `/usr/local/lib/phone-agent/sudoers-agents`, and stops if the rule is still in the tree. A development image is
  unchanged and always has it.
- The owner turns Agents on in the first-boot setup or in Settings > Agents, after a screen that says what it means.
  The root helper `phone-setup` (op `agents-root`) copies the rule in place (checked with `visudo`, mode 0440) or
  removes it. Whatever runs as the owner can reach the helper's socket and the phone's API, so turning it on needs
  the lock screen passcode, or the owner's password when there is none, with the same growing waits as the factory
  reset. The one exception is the first-boot setup: while the password is still to be chosen, and for 15 minutes of
  the same boot after it (boot clock, which the session cannot set), no credential is asked, because the owner is at
  the screen and no agent is signed in yet. Turning Agents off needs nothing.
- With Agents off, no agent turn starts (`/api/chat` and the assistant's tasks answer `agents-off`), and
  `phone-snap` is not called.
- A factory reset puts `/etc` back to the first-boot snapshot: Agents are off again.

The phone's own features still need a few root actions with Agents off. They no longer go through `phone-sudo`'s
open door but through `phone-core` (`/etc/sudoers.d/15-phone-system`, on every image), which takes only these, each
with checked arguments, and then runs them through `phone-sudo` for its policy and audit log:

| Action | Used by |
|---|---|
| `pacman -Sy/-Su/-Syu` with `--needed`, `--noconfirm` and package names | Software update |
| a snapshot of `/` before an update; snapshot numbers | Software update, Storage |
| `du` of one path; `paccache` | Storage |
| the bug report tool | Privacy > Diagnostics |
| `eu-stack` of one process | the hang report |
| the brightness of a flash or torch LED | the flashlight |
| start and stop the Android container, its density and font scale, a file into Android's Download folder, open it, an app's storage permission | Android apps |

What is left for code running as the owner with Agents off: it can install any package from the configured
repositories and run the update, see how big any folder is, and act inside the Android container. It cannot run a
command of its own as root, write a host file as root, or change the sudoers rules. Programs that only the agents use
(`phone-snap`, Android screen reading for agents) stay behind the agents' rule.

## SSH on a release image: off until the owner turns it on (2026-12-02)

A release image built without the owner's key (`OWNER_SSH_PUBKEY`) ships with sshd off, and until #44 the only shell
on such a phone was a login on the USB serial console. Settings > Privacy > Diagnostics > SSH (`ui/settings-ssh.js`,
`shell/ssh.mjs`) now turns it on:

- The owner pastes a public key. phone-server, which runs as the owner, writes it to `~/.ssh/authorized_keys` itself
  (one line, a known key type whose base64 decodes to that type; private keys and several lines are refused; a link
  in place of the file is never followed). Root never writes in the home folder for this.
- Turning SSH on goes to the root helper `phone-setup` (op `ssh`). It needs at least one valid key in that file (read
  with `O_NOFOLLOW`, owned by the owner) and the lock screen PIN, or the owner's password when no PIN is set, with the
  same growing waits as the factory reset. Unlike Agents, the first-boot setup grants no exception: SSH opens a
  network service. Then `systemctl enable --now sshd`. Turning it off needs nothing.
- Key only: `sshd_config.d/10-ovaltine.conf` keeps `PasswordAuthentication no`. The key logs in as the owner, not
  root (root's `authorized_keys` comes only from a build-time key).
- The routes (`/api/ssh`, `/api/ssh/keys`, `/api/ssh/keys/remove`) are refused while the phone is locked, and their POSTs come from the phone's own screens only (`shell-only`, 403): an app page, even one allowed the `ssh` API family, can't add a key that logs in as the owner.
- A development image answers `dev`: sshd is how it is worked on, and the card is not shown.
- What this does not stop: code running as the owner (T7) can add its own key to `authorized_keys` at any time, as it
  could before. While SSH is on, that key gets a remote login. Turning SSH on is what needs the owner.
- A factory reset puts sshd and `authorized_keys` back as the image had them (both are in the snapshots).

Tests: `tools/test-phone-setup-ssh.sh` (the helper's op, fake systemctl), `shell/test/ssh.test.mjs` (keys, the
server side). Not yet tried on a phone.

## Send text to the phone: a short-lived LAN pairing link (2026-12-05)

`shell/pair.mjs` and `shell/ui/pairsheet.js` bring an API key, an SSH public key or other long text from a computer or
another phone (docs/ONBOARDING.md "Send a key to the phone"). It is the phone's only listener outside 127.0.0.1 besides
sshd and Quick Share, so it is narrow on purpose:

| Threat | Answer |
|---|---|
| A listener left open | Exists only while the sheet is open; closed by Cancel, Use it, lock, 10 minutes, 8 wrong codes, 20 sends |
| Someone on the internet or the cellular network | Bound to `wl*`/`en*`/`eth*`/`usb*` addresses only; peers outside private, link-local and loopback ranges are dropped |
| Someone else on the Wi-Fi sends text | Needs the 6-character code shown on the phone (8 tries); the owner sees the sender's address and a masked preview and must tap Use it; a rejected text burns the code |
| An app on the phone reads or injects it | `/api/pair/*` POSTs are the shell's only (403 `shell-only`); the `pair` event carries no text and no code; open and accept wait for the unlock |
| The text in logs or on disk | Never logged, saved or broadcast; the log line names the kind, length and sender |
| The sender's page as an attack surface | Static HTML, `default-src 'none'` CSP, no script, `no-store`, 16 KB body cap, header and request timeouts, 16 connections |
| Sniffing the Wi-Fi | Not solved: plain HTTP (a browser offers no WebCrypto on a plain-HTTP LAN page, and a self-signed TLS page would teach owners to click through warnings). The sheet says so and offers the USB cable address. Short-lived, one-time links limit what a capture is worth, but a captured API key stays valid until the owner revokes it. |

## Apps made on the phone ask before they use private data (2026-11-21)

Since #135 every in-page app runs on its own origin and reaches only the `/api` families its manifest lists. That
list is written by whoever made the app, and agents make apps: an agent-built app listing `messages` and
`contacts` could read both the moment it opened. Now an app in `~/.local/share/phone/apps` (stock apps in `~/phone/apps`
are the phone's own and never ask) waits for the owner the first time it uses a private family: photos, screenshots,
contacts, calls, messages, files, storage, notes, calendar, reminders, recordings, camera. One overlay sheet names
them all (shell/ui/app-access-ask.js); the answer is kept per app and family in `~/.local/share/phone/app-access.json`
and changed in Settings, Privacy, App access. No answer in 45 s refuses and keeps nothing.

Who can answer: only the overlay's page and phone-shell's own page, by socket owner (peer.mjs) plus the shell-origin
checks of #135. An app's own requests carry `X-Phone-App` and are refused; the asks never reach an app's event
stream; an agent or a script with the API token is not phone-shell's WebKit and gets 403. An agent can still tap the
sheet through the screen tools while Agents is on, the same as any other on-screen question. Rollback:
`PHONE_APP_ACCESS=0` in phone-server's environment (apps then use what they declare, as before).

## Recovery: forgotten PIN, stuck lock

As root over SSH (`port/tools/phone-ssh`):

```sh
phone-pin clear                                   # no passcode, counters reset (both /home/.phone-lock and /etc/shadow)
curl -s -X POST 127.0.0.1:7777/api/seen -H @/run/user/1000/phone-api-header   # unlocks once no PIN is set
# Stopping phone-locker or removing /run/user/1000/phone-locked no longer unlocks (2026-10-31): the locker asks the server.
# A locker that cannot reach the server keeps the lock: start phone-server first (systemctl --user -M <user>@ start phone-server).
```

If `phone-pin` is down while a PIN is set the phone cannot be unlocked with the PIN (the check fails closed): start
`phone-pin.socket`, or `phone-pin clear`. The owner's agent can run `sudo phone-pin clear` when asked, which is
the same as the root path, but only while the phone is unlocked. Tested: `sh /home/<user>/phone/shell/test/pin-restart.sh` as root.

## Fingerprints

The real sensor (JIIOV JV0301 under the panel, through the `uff_jv` trusted app over `qcomtee`) runs end to end since
2026-11-04. The fake backend is only used by the tests. On the 8.2 release image (root 5862e165) the owner
enrolled a finger in first-boot setup on 2026-12-05. The "tick" haptic for each accepted touch (`fprint.mjs`) fired
but was too weak to feel; since then a touch plays `click` and a stored print `success` (tap, click, thud), with
the stronger strength curve (docs/HARDWARE.md, Vibration); the owner has not rated an enrolment with it yet. The same finger unlocked the lock screen. Not tried (unverified): a finger
at passcode prompts, sudo or polkit; `phone-lock-fingerprint` (pam_fprintd) is not used. The pieces:

| Piece | Where | What |
|---|---|---|
| `fpjvd` | `usr/local/sbin/fpjvd` (root, `port/rootfs/overlay`), `fpjvd.service`, `etc/dbus-1/system.d/net.reactivated.Fprint.conf`, `usr/local/share/dbus-1/system-services/net.reactivated.Fprint.service` | Owns `net.reactivated.Fprint` on the system bus and speaks fprintd 1.94's Manager and Device API (Claim, Release, EnrollStart/Stop with `EnrollStatus`, VerifyStart/Stop with `VerifyStatus`, ListEnrolledFingers, the Delete calls, the usual properties), plus `org.phone.Fpjvd` (`Finger`, `FingerAt(x, y)`, `MaxPrints`). Asks `phone-pin` as root before it enrols, deletes or verifies (threat model below). Real fprintd is not installed and must not be (same bus name; the unit has `Conflicts=fprintd.service`). |
| backend | `/usr/local/libexec/fpjv-backend` (root 0700; source `port/fingerprint/fpjv-backend/`, MIT, built into every image) | Talks to the trusted app. Contract: `docs/FINGERPRINT-BACKEND.md`. `usr/local/libexec/fpjv-backend-fake` is the tests' stand-in. |
| `fprint-helper.py` | `shell/` | The server's client of the fprintd API. Takes status signals only from the unique name that owns `net.reactivated.Fprint`. |
| `fprint.mjs`, `/api/fingerprints*` | `shell/` | Carry it to the pages; HBM around the capture; `startUnlock` runs the lock screen verify loop; timings in the journal (`fingerprint:` lines). |
| Settings | `ui/settings-fingerprints.js`, `ui/fp-ui.js`, `ui/fp-ui.css`, `ui/fp/` | The list (rename, delete), the Touch ID style Add sheet, Try it. |
| Lock page | `ui/lock-fp.js` (hooked from `ui/lock.js`) | The ring over the sensor, the match and miss animations. |

fpjvd starts on demand (D-Bus activation), starts the backend when a claim needs the sensor and closes it 15 s after the
last operation (`FPJVD_IDLE`), which powers the sensor off. It exits after 3 minutes with nothing to do. Finger names map
to the trusted app's template ids in `/var/lib/fp-jv/fingers.json` (root, 0600); the app keeps its own files under
`/var/lib/fp-jv/data/` through the backend's file listener. `/var/lib/fp-jv` is its own btrfs subvolume, so no snapshot
(per-turn undo, rollback) ever holds a copy of a print and a deleted print is gone. Persist (the factory calibration) is
mounted read-only for each session and never written.

### The touch sequence (end to end)

1. The lock screen (when the policy allows a biometric) or Settings (Add, Try it) shows a glowing ring over the sensor
   at 540,2182 (171 px). The lock screen calls `POST /api/fingerprints/unlock`, which starts `fprint-helper verify`;
   Add calls `/api/fingerprints/enroll` with the passcode. fpjvd opens the backend (1.4 s from cold), which answers
   `need-finger`.
2. A press in the ring blacks out the screen except a white spot over the sensor (HBM lights the whole panel, so the
   rest of the screen must be dark), waits two animation frames so that frame is on glass, then calls
   `POST /api/fingerprints/spot {on, finger, x, y}` with the touch point in panel pixels.
3. The server writes backlight 4095 (HBM) and calls `org.phone.Fpjvd.FingerAt(x, y)`. fpjvd sends `finger X Y` to the
   backend: ENROLL_DOWN or AUTH_DOWN with the touch point (the app logs it as `tp_info`), then CAPTURE_IMG. fpjvd answers
   the call as soon as the frame is taken (`captured`); the server puts the brightness back at once and tells the page,
   which lifts the blackout. HBM lasts about 200 ms per touch (1.5 s cap).
4. The app extracts the features and enrols or matches; fpjvd reports a match or a miss to `phone-pin` (root) and then
   emits `EnrollStatus` or `VerifyStatus`; the server broadcasts it and the page reacts (the glyph fills, the ring
   bursts or shakes, coaching text).
5. Lock screen only: on a match the server asks `phone-pin` to unlock with method `fingerprint`; `phone-pin` says yes only
   if it holds the single-use ticket fpjvd gave it for that match (10 s, same boot) and the policy still allows a
   biometric. A miss starts a new verify at once; the fifth miss since the last passcode entry hides the ring and asks for
   the passcode. A helper timeout (60 s with no answer) or a backend error does not loop: the next press starts again.

From the always-on view (owner 2026-11-14: fingerprint in AOD): the ring stays a dim print and presses on it are not
captures while AOD shows (the screen is too dark for the sensor, and HBM over the AOD view would flash the panel). A finger
held 80 ms on the sensor makes `phone-shell.py` (`TapWake.sensor_hold`) wake the screen. `lock-fp.js` remembers the press
(`pending`; its lift forgets it) and at once puts up the blackout with the white spot (`fp-ui.js holdBlack`), so the wake
goes AOD, black with the spot, unlocked: the lock face never shows in between. 30 ms after the lock face is back it starts
the capture for the finger still down (`bindRing(...).press`). The server's `spot()` does not wait for `bin/aod off`: it
writes `$run/phone-fp-hbm`, takes the owner's level from the AOD flag (`$run/phone-aod`) and lights HBM; `aod off` and
`aod relevel` leave the level alone while that marker is under 3 s old, and `spot()` puts the level back and removes it
after the frame. A press older than 2.5 s is dropped. A press on the spot also starts a verify if none is running (a lock
page armed before a server restart). The policy checks are the same as for any other press. Measured 2026-11-14 with
the owner: see #162.

Measured on the real sensor with no finger (2026-11-04): at normal brightness every frame
is rejected as too dark (`JV0301CheckImageMaxPixel`, 114); with HBM it passes the pixel check even with no delay after
the brightness write (ENROLL_DOWN's 30 ms covers it) and the capture takes 130 to 140 ms. The empty frame is then
rejected by feature extraction (5304). The app asks for 20 enrol touches.

### Fingerprint threat model (2026-11-04)

What is protected: the same as the passcode (the unlock), plus the prints themselves and the right to add one. A
fingerprint is a convenience next to the passcode, never a replacement: the passcode still guards everything that
changes security, and the policy asks for it after a restart, 72 h, 4 h and 5 misses.

| # | Threat | What must hold | How (state after this task) |
|---|---|---|---|
| F1 | Spoof on an optical sensor: a photo, a print, a latex, gelatin or wood-glue cast of the owner's finger | Few tries, then the passcode. No fingerprint for high-value actions | The app's own anti-spoof is unknown (JIIOV publishes nothing; optical sensors are the weakest kind). 5 misses since the last passcode entry make the passcode necessary; a restart, 72 h and 4 h too. Adding or deleting prints, the passcode, security settings and factory reset always need the passcode. Treat it as Android's "class 2" level: unlock only, never payments or secrets. Not tested with a cast (needs the owner's consent and a mould). |
| F2 | Template theft | Prints never leave the device or land in backups and snapshots; root only | `/var/lib/fp-jv` root 0700, files 0600, on its own subvolume (not in snapshots, not in any sync; the factory reset empties it). The app stores each template through QSEE's "fts" trusted storage (`qsee_fts_encrypt`, `qsee_fts_integrity_protect` in the app), which leaves TrustZone through the GP file listener 0x7000 (three copies per print: `<id>`, `.bak`, `.bak.bak`, about 1 MB each), so what lands on disk is sealed by the secure world. Checked 2026-11-05 on the first stored print (byte statistics only, never the contents): each 1,040,436-byte copy has 7.9998 bits of entropy per byte, all 256 byte values, no zero runs and does not compress; the three copies of the same template, written together, all differ (a fresh random IV per write), and the template list is sealed the same way. That shows encryption; the integrity protection is not visible from outside. Root (or the USB rescue shell) can still copy the files. |
| F3 | Replay or injection of an image | No image or feature ever crosses Linux | The sensor's SPI bus belongs to TrustZone; Linux only says "capture now" and gets back result words. Nothing in userspace can feed the app a picture. |
| F4 | A forged match | Only the trusted app's answer can unlock | The match travels app -> backend (root) -> fpjvd (root) -> `phone-pin` (root, uid checked on the socket): a single-use ticket. The server's unlock asks `phone-pin` for it, so a process as the phone user that forges a D-Bus `VerifyStatus` (dropped by the helper's sender check anyway), calls `phone-pin unlock {fingerprint}` or `bio` itself, or kills the helper mid-verify cannot unlock. |
| F5 | The trusted app boundary | We trust the app's answer, nothing else | The app's answer is not signed (no keymaster HMAC key, below): anyone who is root can make the backend say anything. Root is already everything on this phone; `/dev/tee0` is root only (0660 root:root), so the phone user cannot load the app or talk to it. |
| F6 | No Gatekeeper or keymaster binding (known) | Enrolment is authorised by the passcode some other way | The app accepts an enrol token with a zero HMAC because no keymaster key is installed (research/fingerprint.md 9e). So the authorisation lives in `phone-pin`: the passcode opens a grant, fpjvd uses it up at EnrollStart (one passcode entry, one finger). A caller that skips the server's route gets `PermissionDenied` from fpjvd. |
| F7 | Who can enrol, delete or rename | The owner, with the passcode, on an unlocked phone | Server: passcode required, 423 while locked, the grant above; fpjvd: the grant, root or the phone user only (bus policy plus a uid check on every call), prints only for the phone user. Rename is a label only (server side, passcode checked). |
| F8 | The lock policy | Biometrics are the weak factor: the passcode comes back regularly | `phone-pin`: after every boot, 72 h without the passcode, 4 h without an unlock, 5 failed fingerprints. Misses are counted by fpjvd as root, so nothing in userspace can stop the count; a passcode entry resets it. |
| F9 | No passcode | Never a fingerprint unlock without a passcode | fpjvd refuses to verify or enrol while no passcode is set (and fails closed if `phone-pin` cannot answer); removing the passcode deletes every print (server `wipeAll`, and fpjvd wipes stored prints at its next open if that failed). |
| F10 | Denial of service as the phone user | The passcode always works | A process can hold the claim or spam the sensor: the lock screen's fingerprint then fails and the passcode still unlocks. HBM flashes through `/api/fingerprints/spot` need the API token and stop after 1.5 s. |
| F11 | Logs | No template, calibration, image or HMAC data in any log | The backend logs command ids, result words and timings; the app's own log text is shown only with `FPJV_DEBUG=1` (the owner session's temporary drop-in) and with hex-looking lines dropped. The server logs `fingerprint:` timings only. |
| F12 | Power | A verify must not keep the sensor on with the screen off | The lock page cancels the verify when the screen goes dark; fpjvd closes the backend 15 s later (supply off, reset low). Measured below. |

### Tests

- `python3 phone-seed/shell/test/fpjvd_test.py` (on the phone, as root): fpjvd with the fake backend on a private bus, the
  whole API, claims, callers, idle close, backend failures, the helper against it, and the policy against a fake
  `phone-pin` (grants used up, deletes need one, match and miss reported, no passcode means no verify, `phone-pin` down
  fails closed, prints wiped at open with no passcode). 73 checks.
- `sh phone-seed/shell/test/fprint-e2e.sh`: `shell/fprint.mjs` against the same setup with a fake `phone-pin` (enrol with
  a grant, rename, delete, the capture-timed HBM, the lock screen loop with matches, misses, the fifth miss, a refused
  match, a stopped helper, an enrol without a grant, a wrong passcode, a forged `VerifyStatus` from another bus client).
  14 checks. Neither touches the real bus, the sensor, the backlight or the lock screen.
- Real sensor without a finger: two scripts (not published; root, under the phone lock).
- With the owner: a script (not published; enrol, 20 tries with the finger, 10 with another, 5 unlocks;
  prints the false reject and false accept rates and the timings).

### Fingerprint security review (2026-11-04)

Adversarial pass on the real phone (fpjvd, backend, sensor, `phone-pin` and the server as installed; no finger),
the maintainer's unpublished notes as root, with a temporary passcode set through `phone-pin` and cleared afterwards.
Each row tried to break one guarantee of the threat model above.

| Check | Attempt | Result |
|---|---|---|
| Enrol with no passcode | `EnrollStart` over D-Bus as the phone user; `POST /api/fingerprints/enroll` | PASS: fpjvd `PermissionDenied` (no grant); the server 403 "set a passcode first" |
| A D-Bus caller other than the phone user | `Claim`, `ListEnrolledFingers` and `org.phone.Fpjvd.Finger` as `nobody` | PASS: Claim and List refused by fpjvd's uid check ("not allowed"), Finger refused by the bus policy |
| phone-pin from other users | the socket as `nobody`; `bio` and `granted` as the phone user | PASS: connect refused (socket 0660 root:<user>); `bio`, `granted` "root only" |
| Unlock without a match | `phone-pin unlock {fingerprint}` as the phone user with no ticket; `unlock {pin}` with no passcode; a `biofail` from the phone user | PASS: "no fresh fingerprint match"; "unlock is for fingerprints"; the miss count stays 0 |
| Ticket reuse and age | one match, two unlocks; a match 11 s old | PASS: the first unlocks, the second is refused; the old one is refused |
| 5 misses, then the passcode | 5 misses reported by fpjvd, then a match | PASS: `strong` = biometric and the match is refused; a passcode entry resets the count |
| Grant per enrol | EnrollStart with a passcode but no grant; a wrong passcode for the grant; two EnrollStarts on one grant | PASS: refused; no grant; the second is refused |
| The API while locked | `POST /api/fingerprints/enroll` and `/delete` with the right passcode on a locked phone | PASS: 423 for both |
| Backend crash mid-operation | SIGKILL of `fpjv-backend` during an enrol (no handler of its own can run) | PASS: fpjvd turned the supply off and unmounted persist, logged it and stayed up |
| A forged match signal | a second bus client sends `VerifyStatus(verify-match, true)` straight to the helper during a verify | PASS (private bus, `fprint-e2e.sh`): the helper drops it (sender is not the fprint name's owner), nothing unlocks |
| After a reboot | kernel's reboot at 19:12 with the owner's passcode set | PASS: new boot id, `phone-pin` `strong` = boot, `POST /api/fingerprints/unlock` 403 "strong: boot" |
| Power | a suspend with the backend open (supply on, `uff_jv` loaded, enrol waiting) | PASS: deep sleep reached (AOSS 38.4 s, CX 40.2 s, DDR 40.2 s of 43 s); a capture after the resume worked. The lock page still cancels the verify when the screen goes dark, and fpjvd powers the sensor off 15 s later |

Found and fixed during the work (before the pass above):

- Any process as the phone user could enrol without the passcode: fpjvd checked only the caller's uid and the passcode was
  checked only in the server's route. Now the grant (F6).
- Any process as the phone user could make the server unlock by sending a unicast `VerifyStatus` to the helper (the system bus
  allows signals by default and the helper did not check the sender). Now the sender check and the ticket (F4).
- `phone-pin` accepted `unlock {fingerprint}` and `biofail` from any process of the phone user, and the miss count was the server's.
  Now fpjvd reports matches and misses as root and `phone-pin` wants the ticket (passcode lane's `phone-pin`).
- `/var/lib/fp-jv` was a plain directory on `/`: every per-turn snapshot would have kept a copy of each print, and a
  deleted print would have lived on in them. Now a subvolume (F2); the factory reset empties it.
- A SIGKILLed backend would have left the sensor supply on. Now fpjvd cleans up.
- A lock during Try it or an enrol left the reader busy, so the lock screen's verify could not start. Now the lock
  stops them.
- Removing the passcode left the prints in place. Now they are deleted with it (F9).

Open, by design or for later:

- Anti-spoof strength of the JIIOV app is unknown (F1). A cast test needs the owner.
- No keymaster binding (F6) and an unsigned match answer (F5): both rest on root being trusted. Getting the keymaster key
  into the app needs the new-style keymaster interface (research/fingerprint.md 9e).
- Code running as the owner can still do what the owner can (T7 of the passcode model): it cannot enrol or unlock with a
  fingerprint any more, but it can hold the claim (a denial of service; the passcode still works).
- Whether the app seals its template files is checked after the first enrol (entropy only).

PAM: the lock screen does not go through `pam_fprintd`: the server verifies with the helper and `phone-pin` decides.
`etc/pam.d/phone-lock-fingerprint` stays as a ready stack for a consumer that wants `pam_fprintd` (installing the `fprintd`
package would also drop in `fprintd.service` and its activation file: mask both). Nothing calls it.

## Phase 3: data at rest (design only, nothing changed)

Today `/` and `/home` are plain btrfs on UFS: one filesystem on `/dev/sda14`, with `/` on the subvolume `@` and `/home` on `@home`. Taking the phone apart or booting the USB
rescue shell gives everything. The PIN cannot protect that; only encryption keyed from the PIN can.

Options:

| Option | What it gives | Cost and risk |
|---|---|---|
| **LUKS2 on /home, unlock in the initramfs on the touch screen** (the initramfs gets a keypad like `splash.c`, a `cryptsetup` build and the touch driver) | Personal data, agent logins, the browser profile are unreadable without the PIN. System files stay readable (nothing secret). Root stays bootable unattended, so the three-failed-boot rollback keeps working | Biggest part: a touch PIN screen in the initramfs (touch module, framebuffer text, a few hundred lines of C, plus cryptsetup and its libs in a size-limited initramfs). `/home` holds `phone` (the OS sources), snapshots of it (`/home/.snapshots` is a btrfs subvolume of /home, so it is inside the encrypted volume: fine). Services that start before the unlock (phone-server and the session start from `/home/<user>`) would need to wait for it: greetd autologin becomes "autologin after unlock". A wrong key must not count as a failed boot (the rollback counter is in `/var/lib/phone-boot` on root, not in the encrypted part; the unlock screen has to run before `attempts` is incremented or reset it). A forgotten PIN means the data is gone: needs a recovery key on the Mac. Effort: 1 to 2 weeks plus several test boots |
| **LUKS2 on root too** | Also hides the system and the rollback snapshots | The initramfs cannot read `/var/lib/phone-boot` or roll back a snapshot before the unlock, so unattended boot and automatic rollback are lost; every reboot waits for the PIN (including after a crash or a `phone-lowbatt` shutdown). Recovery from a bad boot needs the PIN on the USB shell. High risk on a phone with a hardware debugging path that is "flash and pray". Not recommended |
| **systemd-homed (LUKS home per user)** | PIN-like unlock at login, tidy per-user key | Autologin does not unlock it: greetd would need a PAM unlock with the PIN, so the boot UI has to be the lock screen before any session exists. The session (Hyprland, the shell, agents) lives in the home. A big redesign, and homed on btrfs LUKS uses a loop file or a partition image, losing the current snapper subvolumes for /home. Not a fit |
| **fscrypt on btrfs** | File-level keys per directory | Linux 7.3 btrfs does not support fscrypt for a mounted tree with snapshots and send/receive in a complete way (fscrypt support for btrfs landed in recent kernels but is not enabled in our config and has no clear story with reflinks and snapper); it would need a kernel change and testing. Not now |
| **TPM-less key** | There is no TPM. The PIN or a key derived from the PIN plus a hardware-bound secret (the TZ RPMB or the keystore through `qcomtee`) is the only option. A PIN alone derives a key an attacker can brute force offline at the speed of argon2id on a PC: 4 to 6 digits fall in seconds, so a long passphrase is needed for real protection, or the hardware-bound secret rate-limits guesses in TZ | A TZ-bound secret is a research project that depends on the same `qcomtee` work as the fingerprint sensor. With only the PIN, LUKS is protection against casual loss, not a lab |

Recommendation: LUKS2 on `/home` only, with a separate disk passphrase (can be the PIN for convenience, a long one for
real protection), unlocked in the initramfs, after the TZ key work if the owner wants guess limiting. First step with no
risk to boot: rehearse on the spare slot with a loop-mounted image and a test initramfs, never on the live `/home`.
Decision needed from the owner: how much a forgotten PIN may cost (data loss without a recovery key) and whether a
long passphrase is acceptable on a phone.

## Passcode: threat model (2026-11-04, written before the code)

The owner asked for passcode unlock that "actually secures the phone". This section says what that means here: what
is protected, from whom, by what, and what stays open. The review at the end of this file tests each row.

### What is protected

The owner's data and accounts behind the lock screen: messages and notifications, photos, files, the browser
profile and its logins, the agents' logins (each agent can act as the owner and has root through `phone-sudo`),
and the ability to change the phone (Settings, ~/phone). The passcode guards the screen and the API. It does not
encrypt the disk (Phase 3 above): anything that reads the flash directly gets the data without it.

### Who attacks, and what holds them

| # | Attacker or event | What they can try | What must hold | Before this task |
|---|---|---|---|---|
| T1 | A thief or a curious person holding the locked phone | Touch anything on the lock screen, the hardware keys, guess passcodes | Only the lock page gets input; the page can do nothing but unlock through `phone-pin`; guesses cost growing waits | Holds (session lock since 10-27, takeover fix 11-03); the guesses are the weak part (T9, T10) |
| T2 | The same person with a USB or Bluetooth keyboard | Hyprland key binds, VT switch (Ctrl+Alt+Fn), SysRq | Binds marked `locked` are only power, volume and media; a VT switch must not reach a login prompt; SysRq must not kill the locker | Not checked. CONFIG_VT=y, logind starts a getty on a VT you switch to, and the development root password is `ovaltine` |
| T3 | Physical access over USB, serial and the boot keys | USB serial root console, telnet in the initramfs, Volume Down rescue shell, Volume Up rollback, fastboot | Release images: no root over USB, no rescue shell (initramfs `RELEASE=1`), login prompt on ttyGS0. The rollback must not undo the passcode or its counters | Development image is open by design (root autologin on ttyGS0, rescue shell). The Volume Up rollback works on release images too and puts `/etc/shadow` and `/var/lib/phone-lock/state.json` back to the last good snapshot: it resets the wrong-passcode counter, and removes a passcode set after that snapshot |
| T4 | Offline guessing from a copy of the flash | Read `/etc/shadow`, run yescrypt on a PC | Only encryption keyed from the passcode, with guess limiting in hardware, stops this (Phase 3). Until then: a long alphanumeric passcode and a higher yescrypt cost buy time | 4 to 6 digits only, default yescrypt cost: all of them fall in minutes |
| T5 | A sandboxed app (Flatpak) or an Android app (Waydroid) | Reach 127.0.0.1:7777, open a second session lock client, post notifications, draw over the lock | API token (401 without it), `allow_session_lock_restore` false (second lock client is disconnected), nothing draws over the session lock, notification text is shown as text only | Holds since 11-03. Notification icons may be `http(s):` URLs: the lock page would fetch them, a ping to the sender every time the phone locks |
| T6 | A malicious web page in the browser | Cross-origin POSTs, DNS rebinding to read GETs | Origin and Host checks, then the token | Holds (checks run before every route) |
| T7 | Code running as the owner (the phone user) outside a sandbox: the agents, scripts, the owner's own tools | Everything the owner can: edit lock.js, call the API with the token, `hyprctl`, remove the lock flag, `sudo` through `phone-sudo` (a release image: only after the owner turned Agents on, see "Agents' root" below) | Policy, not enforcement: agents are root-equivalent. What must still hold: no agent turn starts on a locked phone; `phone-sudo` refuses `phone-pin` (but `status`) while locked; nothing short of the passcode makes the server say unlocked | `phone-sudo` decides "locked" from the flag file alone, which the phone user can remove (the locker puts it back after the server answers, a window of tens of ms). A rm then `sudo phone-pin clear` in that window removes the passcode. `phone-pin`'s `unlock` op takes `method:"pin"` without any PIN (it moves the 4 h window) |
| T8 | Shoulder surfing | Watch the keys | Keys do not change look per digit beyond a press glow; dots only; no digits echoed; alphanumeric field shows dots with the last character briefly hidden too | Holds for digits |
| T9 | Rate limits across reboots, restarts and clock changes | Reboot or kill the check half way to skip a counted failure; move the clock (RTC, NTP, a spoofed network) to skip a wait or stretch the 4 h and 72 h windows | A failure is counted before the check runs; waits are measured on the boot clock and start again in full after a reboot; the 4 h and 72 h rules use the boot clock inside a boot (a new boot always asks for the passcode) | The count is written after PAM answers; waits and windows are wall clock (`time.time()`); a clock set back stretches the fingerprint window, a clock set forward ends a wait |
| T10 | Too short a passcode | Guess 4 digits by hand | 6 digits recommended and the default; alphanumeric offered; the waits make 4 digits take months by hand | 4 to 6 digits only, 4 offered first |
| T11 | Crash or restart of the locker, the server, the compositor, `phone-pin` | Kill each (as the phone user, as a crash), crash-loop the locker, restart the server while locked | Locker dead: the compositor keeps the session locked and the unit takes it over. Server down: the locker keeps the lock (it unlocks only on the server's word). Compositor restart: the session starts locked when a passcode is set. `phone-pin` down: the check fails closed | Holds for locker and server (10-31, 11-03). Boot order: since 2026-11-04 phone-shell waits for the lock, and since #176 (2026-11-15) with no time limit (a CPU-starved boot after the 2026-11-14 23:34 hard reset held no lock for almost 4 min while the 8 s and 5 s waits had already let the home screen start). A locker that fails at start every time now leaves a black, locked screen; tested against stub commands, not yet on the phone |
| T12 | Notifications and quick settings on the lock screen | Read message text, act on notifications, open the trays | Trays and banners cannot draw over the session lock; the lock page shows notification text unless "Hide notification content" or the app's own "Show on lock screen" is off; actions and opening are refused while locked (423) | Holds; content shows by default (owner's choice, as iOS) |
| T13 | The API while locked | Security routes (change or remove the passcode, fingerprints, hide content) | They need the current passcode and count against the same limit. Better: refuse them while locked, so the lock page cannot reach them at all | They work while locked (with the passcode) |
| T14 | Timing side channels | Measure how long a wrong guess takes, compare strings in the server | The server holds no passcode or hash, `phone-pin` keeps none, PAM's yescrypt costs the same for every guess and pam_unix waits about 2 s after a failure | Holds; the digit count (4 or 6) is public by design, as on iOS, so the keypad can submit by itself |
| T15 | The lock page itself | A link or a navigation in the lock WebView, a context menu, the inspector, a new window | The lock WebView loads only lock.html; any other navigation and every new window is refused; no inspector, no context menu | Inspector and context menu are off; navigation is not restricted |
| T16 | The passcode in transit and in memory | The OSK learning it, logs, process lists | The lock page has its own keys (the OSK cannot draw over the session lock and must never learn a passcode); Settings uses the same keys; the passcode goes page -> server -> `phone-pin` over local sockets only, never in argv, never logged | Digits only; `chpasswd` gets it on stdin (good) |
| T17 | Recovery | Forgotten passcode, stuck lock | Development phone: root over SSH, `phone-pin clear`. Release phone: no way past the passcode from the phone; a reinstall (fastboot) erases it. The setup screen says this before the passcode is set | Documented above for the development phone only |

### Design decisions for the passcode

1. Kinds: 6 digits (the default and recommended), 4 digits, or alphanumeric (4 to 64 printable ASCII characters,
   at least one that is not a digit). The kind and, for digits, the length are public (the keypad submits at the last
   digit); an alphanumeric passcode's length is not.
2. Storage: only `phone-pin`, as now: the `phonepin` account's yescrypt hash in `/etc/shadow`, checked by pam_unix
   (service `phone-lock`). New: `phone-pin` also keeps its state (counters, times, kind, and a copy of that shadow
   hash) in `/home/.phone-lock` (root, 0700), which the Volume Up rollback never touches (it swaps `@` only) and the
   per-turn undo skips (snapper filter). At every start `phone-pin` puts the shadow entry and the `pin-set` flag back
   in line with that state, so a rolled back `/etc/shadow` cannot remove or replace the passcode, and the counter
   cannot be reset by a rollback. A factory reset still clears it (the reset empties the filtered paths).
3. Cost: yescrypt at a higher cost factor, chosen on the phone so one check stays under about 250 ms.
4. Guess limit: the failure is counted before PAM runs. Waits as before (4 free, then 30 s up to 30 min), plus 1 hour
   from the 16th failure on. Waits are boot-clock: a reboot starts the current wait again in full.
5. Policy windows (4 h, 72 h) use the boot clock within a boot; a new boot always wants the passcode.
6. `phone-pin` `unlock` accepts only `method:"fingerprint"` (the passcode path is `verify`).
7. Server: security routes answer 423 while locked; `POST /api/seen` asks `phone-pin` when the `pin-set` flag is
   missing instead of trusting the flag (fails closed if the flag says set and `phone-pin` is down, as now).
8. `phone-sudo`: "locked" means the flag exists, or the server says locked, or the locker unit is running.
9. Lock page: refuses every navigation but its own page and every new window; notification icons only from the
   phone itself. Keypad and alphanumeric keys are drawn in the page with raster key art, no OSK.
10. Keyboard and VT: no getty on spare VTs (logind `NAutoVTs=0`, `ReserveVT=0`), so a VT switch from a keyboard shows
    nothing usable; SysRq stays at 16 (sync only).
11. Boot: with a passcode set, phone-shell and the rest start only once a locker holds the lock, with no time limit: phone-locker first, the fallback from 8 s, both started again every 30 s.

## Passcode: as built (2026-11-04)

| Piece | Where | What it does |
|---|---|---|
| Passcode check and policy | `usr/local/sbin/phone-pin` (root, `phone-pin.socket`) | The passcode is the `phonepin` account's password: yescrypt at cost 8 (about 200 ms on the phone; made with libcrypt, written with `chpasswd -e` on stdin), checked by pam_unix through `etc/pam.d/phone-lock` (`nodelay`: the counted waits are the rate limit). Kinds `digits` (4 to 6) and `text` (4 to 64 printable ASCII). The failure is saved before PAM runs; an empty try is not counted. Waits on the boot clock, restarted in full after a reboot. Ops for the fingerprint lane: `bio` (root), `unlock {method:"fingerprint"}` with a 10 s single-use ticket, `grant`/`granted` (5 min, `consume`) |
| State outside rollbacks | `/home/.phone-lock/state.json` (nested btrfs subvolume of @home, root 0700) | Counters, times, the kind and a copy of the shadow hash. Snapshots of @home do not hold it, the Volume Up rollback (which swaps @) cannot touch it. Every phone-pin run first puts `/etc/shadow`'s phonepin entry and `/var/lib/phone-lock/pin-set` back in line with it (`reconcile`); `phone-pin-sync.service` does the same at boot before greetd. A missing or broken state never weakens anything (rebuilt from shadow with a wait armed). The factory reset empties it (`phone-setup` ROOT_WIPE) |
| No other door to the hash | `etc/pam.d/system-auth`, `su`, `su-l` | `auth requisite pam_succeed_if.so user != phonepin`: `su phonepin`, `login` on the USB serial console, sshd's PAM and everything else that includes system-auth refuse that account before asking for a password (each would otherwise be a guessing oracle without phone-pin's waits) |
| Server | `shell/server.mjs`, `shell/lockpin.mjs` | Holds no passcode or hash. `POST /api/seen {pin}` asks phone-pin; the pin-set flag is not trusted alone. Security routes (`/api/security/pin`, `settings`, `verify`, fingerprint enroll, rename, delete) answer 423 while locked. Starts locked when phone-pin says a passcode is set. Starts a new locker if none runs 2.5 s and 6 s after a lock. Its port is `systemd/phone-server.socket` (held by systemd across restarts; the server listens on fd 3) |
| Locker | `shell/phone-locker.py` | Session lock as before; the lock WebView refuses every navigation but lock.html and every new window; full frame rate (WebKit's 60 fps preference off, as phone-shell); `refresh-busy` hint while the pane animates; leaves as a failure (so systemd starts a new one) if it was locked again while it let go |
| Lock page | `shell/ui/lock.html` (CSP: only this server), `lock.js`, `passcode.js`, `passcode.css`, `keys/*.png` (`keys/make-keys.py`) | Keypad: 80 px round keys with letters, input on touch down, raster glow on press, dot pop, red damped shake on a wrong passcode, "N tries before a wait", a live countdown with a bar during waits, Emergency (says plainly that there is no SIM) and Cancel or Delete. Alphanumeric: its own letter keyboard (three layers, shift and caps lock, no key previews), never the OSK. The pane is the wallpaper blurred small and scaled 8x. A USB or Bluetooth keyboard types into the same entry |
| Settings | `shell/ui/settings.js` (Security) | Set up: choose 6 digits (recommended), 4 digits or letters and numbers, type, a strength note (a weak one is shown once and kept only if typed again), confirm. Change and Turn off need the current passcode (Turn off also says what it costs and deletes fingerprints). What a forgotten passcode costs is said before it is set |
| Boot | `bin/session-start` (from `hypr/hyprland.lua`) | With a passcode set: phone-server (it draws nothing), the flag, phone-locker, the fallback locker from 8 s, both started again every 30 s; phone-shell and the rest only once one holds the lock, however long that takes. If neither can, the screen stays black and locked (reach the phone over SSH) (after a 2026-11-14 boot ran almost 4 min unlocked) |
| Keyboard VT switch | `etc/systemd/logind.conf.d/20-no-spare-vt.conf` | `NAutoVTs=0`, `ReserveVT=0`: a VT switch from a keyboard reaches no login prompt |
| phone-sudo | `usr/local/bin/phone-sudo` | "Locked" is the flag, or a running locker, or the server's word (with a passcode set, no answer counts as locked); refuses writes to `/home/.phone-lock`. phone-pin's own `clear` refuses a caller from the owner's session (loginuid 1000) while locked, whatever path started it |

Tests: `sudo python3 ~/phone/shell/test/passcode_test.py` (phone-pin's logic against a fake shadow and fake clocks; 67
checks, all pass on the phone 2026-11-04). End-to-end scripts used for the review: the maintainer's unpublished notes.

## Passcode: security review (2026-11-04)

Two passes: the tests below on the phone (self-review, every row of the threat model), then a separate reviewer who read
the code cold and tried to break it on paper (R1 to R8). Every fix was pushed and checked on the phone the same evening;
outputs in the maintainer's unpublished notes.

### Tried on the phone (locked, with a temporary test passcode)

| Attempt | Result |
|---|---|
| API while locked: change or remove the passcode, verify, security settings, fingerprint enroll, navigate to Settings, a chat turn | PASS: 423 for each |
| `POST /api/seen {}` (no passcode) | PASS: 403, and not counted as a guess |
| Wrong passcodes | PASS: 4 free, the 5th starts a 30 s wait, a try during it is 429 and PAM is not run |
| Wall clock moved 10 min forward during a wait | PASS: 29136 ms left before, 29034 after |
| Remove the lock flag | PASS: put back, still locked |
| Remove the flag, then the agents' `sudo phone-pin clear` in the gap | PASS: refused (77) |
| Agents' `sudo rm -rf /home/.phone-lock` | PASS: refused (77) |
| `kill -9` the locker | PASS: "session locked (taken over)", still locked |
| A second session lock client | PASS: Wayland protocol error, disconnected, still locked |
| Restart phone-server while locked | PASS: still locked |
| Stop phone-pin's socket, then the right passcode | PASS: 503, still locked (fails closed) |
| Simulated rollback: shadow entry `!*`, pin-set flag deleted | PASS: the next phone-pin call restored both |
| Unlock and lock again after 0.05, 0.3 and 0.8 s | PASS after R3's fix: a locker and the session lock each time |
| Bind 127.0.0.1:7777 as the phone user all through a phone-server restart | PASS after R1's fix: 0 of 1075 tries |
| `su phonepin` from the owner's session | PASS after R2's fix: refused before a password prompt (before: it prompted, an unlimited guessing path) |
| Ctrl+Alt+F2 from a virtual keyboard (uinput) while locked | Hyprland switches VT even while locked. PASS after the logind change: tty2 has no getty; Ctrl+Alt+F1 back, still locked. Before: logind would start a login prompt there (development root password) |
| The lock page with the new CSP; digits and letters typed with touches | PASS: renders, unlocks with the right passcode, shakes on a wrong one |
| Not run on the phone | A compositor restart (it would close the owner's windows): `bin/session-start` was tested against stub commands; a real USB keyboard (USB host mode untried); a real Volume Up rollback (needs a reboot; simulated above) |

Frame times of the passcode pane (journal "perf pane", panel held at 120 Hz; synthetic taps do not raise the refresh
rate by themselves, a finger does): p50 8.0 ms, p95 10 to 12 ms over about 380 frames per run; 2 or 3 frames of 22 to
28 ms while the pane fades in, and one 69 to 80 ms frame at the first wrong-passcode answer of a lock (the second
wrong answer had none; a warm-up of the wrong look did not remove it; the cause is the error haptic, item 6 below). The first version blurred the wallpaper at full
size (a 52 ms first frame) and the locker was capped at 60 fps by WebKit (p50 16.7 ms); both fixed.

### The reviewer's findings

| # | Finding | Status |
|---|---|---|
| R1 | High. While phone-server was down (crash, 2 s restart gap, an agent's restart) any local program, a Flatpak included, could bind 127.0.0.1:7777, tell the locker "unlocked" (the session lock goes) and collect the API token from the locker's header and the lock page's cookie | Fixed: `phone-server.socket` holds the port permanently; checked (0 of 1075 binds) |
| R2 | Medium-high. `su phonepin`, and on release images `login` on the USB serial console, check the passcode through pam_unix with no phone-pin wait: a guessing oracle (faillock's limit resets at boot) | Fixed: pam_succeed_if in system-auth, su, su-l; checked |
| R3 | Medium. A lock within about a second of an unlock found the old locker still exiting: no session lock, only the home page overlay | Fixed in both the locker (exits as a failure, the unit restarts it) and the server (starts a locker that is missing); checked |
| R4 | Medium. A Volume Up rollback restores the last "good" snapshot, which predates today's code until the next healthy boot: the old phone-pin ignores `/home/.phone-lock` | Closed 2026-11-04 19:13: a reboot (kernel lane, 19:12) and phone-boot-ok made good snapshot 682, which holds all of this. The class stays for future security changes until a reboot follows them; lasting fix (kernel lane): a minimum security level kept outside @ that the initramfs will not roll back past |
| R5 | Low-medium. The server decided "locked at start" from the pin-set flag alone | Fixed: phone-pin's answer locks it too |
| R6 | Low. A notification icon could break out of the CSS `url()` on the lock page and make it fetch from anywhere | Fixed: CSP (only this server), quoted and checked icon paths |
| R7 | Owner code. `sudo python3 /usr/local/sbin/phone-pin clear` (or a copy) passed phone-sudo's name check while locked | Fixed in phone-pin itself (loginuid 1000 and locked: refused). Root-equivalent agents could still get around it (they are root); the rule is policy, as before |
| R8 | Low. 4 digits with a 1 h cap: about 7 months of guessing on the phone | Waits grow to 3 h from the 26th wrong try (half the 4-digit space then takes about 1.7 years); 6 digits stay the default |

### Still open

1. Data at rest (Phase 3 above). A copy of the flash gives everything, and the yescrypt hash of a 6-digit passcode
   falls to an offline search in hours on a PC; a long alphanumeric passcode holds up much better. Only encryption
   keyed from the passcode with hardware guess limiting (TrustZone) fixes this.
2. Development image: root autologin on the USB serial console, the Volume Down rescue shell and telnet in the
   initramfs give root to anyone with a cable. Release images close these (`RELEASE=1`).
3. R4 above: closed by the 19:12 reboot (good snapshot 682). Any later security change is again exposed to a Volume Up
   rollback until the next healthy boot (not fixed yet).
4. Code running as the owner (agents, scripts, a Flatpak given `--filesystem=home` or `host`) can edit `~/phone`
   (lock.js, the server) and so capture the passcode the next time it is typed. Putting the locker and its page under
   their own user, outside `~/phone`, is the way to close it.
5. Fixed the same evening: if phone-locker cannot start (a bad edit in ~/phone, a broken WebKit), the
   server starts `/usr/local/lib/phone-lock/locker-fallback.py` (root-owned, outside ~/phone, GTK and
   gtk4-session-lock only, no WebKit) 7 s after a lock that no locker holds; `bin/session-start` does the same at
   session start. It takes the session lock with a plain clock and passcode keys, sends the passcode to the server like
   the real lock page, lets go only on the server's word, and steps aside when phone-locker holds the lock again.
   Tested with phone-locker made to fail at start. What is left: if GTK or
   gtk4-session-lock themselves are broken, neither locker runs and only the home overlay and the 423 guards remain.
6. The one long frame at the first wrong-passcode answer (above). Narrowed down 2026-11-04 18:3x: it is the haptic. With
   the error haptic off the frame went (max 24 ms); with a single "thud" instead of the three clicks it was 56 ms; the
   second wrong answer of the same lock never has it. So the first strong vibration after a pause stalls a frame
   (hapticd or the haptics driver waking the motor), which is for the kernel or haptics side.
7. "Hide notification content" is off by default (the owner's choice, as on iOS); with a passcode set, notification text
   is readable on the lock screen until it is turned on.

## Confirm it's you: the system biometric prompt, threat model (2026-11-04, written before the code)

The owner asked for one OS prompt, like Android's BiometricPrompt, that any part of the phone can ask for before a
sensitive step: opening a locked app (app lock), showing saved passwords, a payment or a risky agent action (media's
#37 phone-use agent: pay, buy, send, delete, post, call), changing security settings, showing hidden notification
content. It shows "Confirm it's you" with the fingerprint, the passcode as the fallback, and the passcode only for
someone with no prints. This section says what the prompt protects, from whom, and how, before any of it is built.

### What is protected

The owner's intent: a confirmed request means the owner, holding the phone now, saw this reason and agreed to it.
Behind that sit the same things as the lock (data, accounts, money, the agents' power to act as the owner). The
prompt is not a second lock: it never unlocks the phone, and an unlocked phone stays the condition for most callers.

### Who attacks, and what must hold

| # | Attacker or event | What they can try | What must hold |
|---|---|---|---|
| C1 | An app (Flatpak, Waydroid) or a web page | Draw its own "Confirm it's you" to phish the passcode; post a confirm for a reason the owner did not start; read or replay a result | The real sheet is drawn only on the session lock surface (phone-locker, `ext-session-lock-v1`): while it is up the compositor draws and sends input to nothing else, so no app can cover it, read its touches or fake one. Each real sheet shows the owner's personal confirm mark (a word and a raster image the owner picks at setup, kept by the server in a file sandboxed apps cannot read); a sheet without it is not ours, and Settings says so. API callers need the server token (sandboxed apps and web pages do not have it). |
| C2 | The phone-use agent or any automation acting for the owner | Tap its own confirm, type the passcode, wait for a match from an unrelated unlock | A fingerprint confirm needs a match the TA reports to phone-pin as root (fpjvd's single-use ticket, 10 s), bound to the confirm the server is running: an injected touch cannot make a match. While a sheet is up the server refuses the agent's injected input, and the agent overlay hides and takes no input (media). The passcode is never shown, logged or sent to the caller; screen captures through the server are refused while a sheet or a keypad is up. |
| C3 | A person holding the unlocked phone (borrowed, grabbed) | Confirm with their own finger, guess the passcode | Only enrolled prints match (FAR 0 of 10 measured 2026-11-04). Fingerprint misses count toward the same 5 as the lock (then passcode only); passcode guesses count toward the same waits as the lock (phone-pin `verify`). |
| C4 | Policy bypass | Use a fingerprint after a reboot, after 72 h, after 5 misses | The prompt asks phone-pin's `strong` first and offers only the passcode when it is set, the same rules as the lock. A failed confirm never resets a counter. |
| C5 | Replay and confusion of the result | Reuse a confirmed result for a different action, a different app or later | The server answers a confirm with a single-use token bound to the request id, the caller (app id), and a hash of the reason text, valid 60 s. The route that does the sensitive thing (passwords, app lock, payment, security settings, the agent's risky step) asks the server to consume that token for its own action; a token for another app, another reason, a used or an old one is refused. In-process callers (the agent in phone-server) get the same check through a function, no token on a socket. |
| C6 | Prompt flooding and fatigue | Raise sheets until the owner taps yes out of habit; raise them behind other work | One sheet at a time; at most 3 prompts per caller per minute and 10 per hour; a cancel counts; a caller that is refused 3 times in a row waits 5 minutes. No prompt while the phone is locked or the screen is off (the lock owns that state; hidden notification content is shown by the lock page's own fingerprint path). The reason text is shown as plain text, at most 140 characters, with the caller's name from the server's own app table, never a name the caller supplies. |
| C7 | A crash in the middle | Kill the locker, the server, fpjvd or phone-pin while a sheet is up | Every failure is a "no": the server answers `confirmed:false` on any error, timeout (default 60 s, at most 120 s) or restart, and keeps no half state; a locker that loses the sheet goes back to the unlocked session exactly as before the prompt (it took the session lock only for the sheet). |
| C8 | Code running as the owner outside a sandbox (T7 above) | Everything the owner can: read the server token, call the confirm route, edit the page, drive `hyprctl`, screen-capture through the compositor | As for the lock: policy, not enforcement. It can raise prompts and read their outcome, but it cannot make a match or learn the passcode from the prompt itself; it can screen-capture the compositor directly, which only a locker under its own user closes (open item). |
| C9 | The confirm sheet as a new way to unlock | Get from the sheet to the home screen or an app | The sheet has no navigation, no links and no other view; it ends in the state the phone was in. It never calls phone-pin `unlock`. |

### Design decisions (to be checked by the review at the end)

1. Surface: phone-locker gains a "confirm" mode. The server asks it to take the session lock and load
   `confirm.html?id=<request id>` on the lock surface (same refusals as lock.html: no other navigation, no new
   window, no inspector). When the request ends, the locker releases the lock (the phone was unlocked before) and
   the session is exactly as it was. While the phone is locked no confirm starts.
2. Fingerprint: the server starts one verify for the request (fprint.mjs). On a match, phone-pin op `confirm`
   (new, root side) consumes fpjvd's ticket and answers yes without touching the unlock state. A miss is counted
   by fpjvd as for the lock. `strong` set: the sheet opens on the passcode keys.
3. Passcode: the sheet's own raster keys (passcode.js), checked by phone-pin `verify` (counted, waits apply).
   No prints enrolled: passcode only. No passcode set: no secure confirm exists; the server answers
   `{confirmed:false, reason:"no-passcode"}` and callers that need security refuse (the agent asks in its own UI).
4. API (server, token required): `POST /api/auth/confirm {reason, app?, timeoutMs?}` answers when the owner is done:
   `{ok, confirmed, method: "fingerprint"|"passcode"|null, token?, reason?}`; `token` is single-use (C5).
   `POST /api/auth/consume {token, app, reason}` (or `auth.consume()` in process) checks and burns it.
   In process: `auth.confirm({reason, app, by, timeoutMs}) -> {confirmed, method}` for server code (the agent).
   `app` is the caller's id from the server's app table; external callers are identified by the server, never by
   what they claim.
5. Rate limits in the server (C6); every request, outcome and caller is logged without the reason text's details
   beyond its length and hash.
6. Personal confirm mark (C1): Settings > Security > "Confirm mark", picked when the passcode is set up; shown on
   every confirm sheet and on the lock page's keypad.
7. Tap mode (2026-11-21, a mod's OK): `auth.confirm({..., allowTap: "always"|"no-passcode", title, detail})`.
   A tap request shows Allow / Don't allow on the same protected sheet, with the caller's title and up to 8 plain detail
   lines, and no fingerprint or passcode. `"no-passcode"` is a tap only while no passcode is set; with one it is the
   normal sheet. The sheet op `allow` finishes it only when the HTTP connection is phone-locker's WebKit
   (`peer.fromLocker`), and answers 403 to anything else, so a token holder can't press Allow for itself. A tap can't
   answer a fingerprint or passcode request, and a fingerprint or passcode finish on a tap request is a no.
   `allowTap` and `require` can't be combined. Callers: only in-process server code (shell/mods.mjs); the HTTP
   `/api/auth/confirm` route doesn't pass it. docs/MODS.md "The owner's OK" has the mod side.
8. Agent trust (2026-12-07, shell/agenttrust.mjs). The owner said: "make it so i dont have to Confirm its
   you when agent is working". The sheet kept stopping runs the owner had just started, for steps they had asked for.
   Settings > Privacy > "While an agent works" now lets the owner trust their agents on their unlocked phone:
   - Modes: "unlocked" (the default: "Don't ask while an agent is working"), "grace" ("Ask once every 15 minutes":
     one fingerprint or passcode yes for a covered step opens a 15 minute window, ended early by any lock or a stricter
     setting) and "ask" (every time, as before #86).
   - Categories, each one a switch: taps and keys in apps (agentuse.mjs, app `agent`, on), texts the agent sends
     (messages.mjs, app `messages`, on) and the voice assistant's gated steps after reading the web or the screen
     (voicegate.mjs, app `assistant`, off, because that gate exists for prompt injection).
   - A covered step answers `{confirmed: true, method: "trust"}` with the usual single-use token (C5), so the route
     that acts still consumes it for its own caller and reason. The server log says `-> yes (trust: unlocked|grace)`,
     and the agent's step list says "Allowed without asking".

   | # | Risk | What holds |
   |---|---|---|
   | T1 | An agent or a process trusts itself | Only an in-process caller can offer a category (`trust` in `auth.confirm`): agentuse, messages and voicegate. The HTTP `/api/auth/confirm` route never passes one, and a category counts only for its own app id and caller (`agent`/`messages` by `agent`, `assistant` by `assistant`), so a `proc.*` or `unit.*` caller always gets the sheet. |
   | T2 | The hard lines (W2, C2) | Password reveal, fill and save, passkeys, app lock, security settings (`require: "passcode"`), a mod's OK (`allowTap`), mod adopt and automations never offer a category, and agenttrust also refuses the app ids `passwords`, `browser`, `mods`, `automations`, `applock` and `security` outright. Agents still never receive secrets: no route that returns one changed. |
   | T3 | An agent, or text it read, turns trust on | Changing the setting to trust more (`POST /api/privacy/agent-trust`) needs, when a passcode is set, a "Confirm it's you" token for "Change agent trust" answered with the fingerprint or the passcode (a `trust` or `tap` answer is refused), or the passcode itself. Making it stricter needs nothing. The change is never journaled for a turn's undo. Editing settings.json by hand is C8 (code running as the owner): policy, not enforcement. |
   | T4 | An injected page drives a payment | Money labels never offer a category (`MONEY` in agenttrust.mjs, `moneyOnScreen` in agentuse.mjs): a tap whose label starts with pay, buy, purchase, checkout, place order, subscribe, donate, transfer, send money, sell or tip, and an unlabeled tap or an Enter while such a control is on screen. A canvas screen with nothing readable is not covered by this check. |
   | T5 | Trust outlives the owner's attention | Never while locked (checked before trust), never with no passcode set, and only while a run the owner started is going (a chat turn, an Ask task, a voice session). The grace window ends at any lock and on a server restart, since it is kept in memory only. |
   | T6 | A runaway loop | At most 30 trusted answers per caller per minute. After that the sheet comes back, with its C6 limits. |
   | T7 | A prompt-injected agent texts or deletes on the owner's behalf | Accepted by the owner for the covered categories while the setting is on. The agent could already reach the network and root (the top-level SECURITY.md, "Agents and LLM tools"), so the sheet was never the boundary for exfiltration. Snapshots undo file deletes. "Ask once every 15 minutes" or "Always ask" give the old behaviour back. |
   | T8 | The sheet busy with another request | Unchanged: `busy` and an agent step is skipped. Trust doesn't jump a sheet that's already up. |

## Passwords: the system password manager, threat model and first cut (2026-11-06)

The goal is iOS 26 Passwords or Android's Credential Manager: one store for passwords, one-time codes and passkeys,
filled in the browser and in apps after a fingerprint, readable by nothing else. Today the browser keeps its own store
with `--password-store=basic` (a key every Chromium build shares), and gnome-keyring runs with an empty password.

### What is protected, and from whom

| # | Attacker | Wants | What holds |
|---|---|---|---|
| W1 | An app (Flatpak, Waydroid) or a web page | Read saved passwords, phish one, fill one into its own form | The vault file is encrypted. Its key lives only in phone-server's memory, and Yama (`CONFIG_SECURITY_YAMA=y`) stops processes that aren't descendants from reading it. Routes that return a secret answer only two callers, both identified by `peer.mjs` from the socket's process, never from the request: the shell's WebKit and the phone's own Chromium (through its extension). Note: "the shell" is every page the shell loads, so it includes every app under `~/phone/apps` (same origin, one network process). It keeps out sandboxed apps, curl and agents calling the API directly, but not an app an agent wrote, which is why every session still needs "Confirm it's you". Per-app origins are not done yet. Sandboxed apps have no token anyway. A page never sees a password it did not get filled, and the extension fills only the frame the owner tapped, only after a confirm that names the site. The site's origin comes from Chromium's sender URL. |
| W2 | An agent or automation acting as the owner (token holder) | Read a password, or ask for a fill and catch it | No route returns a secret to a caller that is neither the shell page nor Chromium (`code: caller`). Every reveal session and every fill or passkey use needs "Confirm it's you", which an agent cannot pass (C2). The owner's agent trust (decision 8 above) never covers these: they always show the sheet. The agents get no passwords tool. |
| W3 | A person holding the unlocked phone | Open Passwords and read everything | Opening the app needs a confirm, and the session ends after 5 minutes idle, 15 minutes in all, or any lock. Each fill needs its own confirm. |
| W4 | A thief with the locked phone | Anything | Every route answers `locked`. The lock ends every session. |
| W5 | Physical access: the USB rescue shell, the flash taken out | The vault | They get the vault file and the root-only pepper. The key is wrapped under the passcode, stretched by scrypt and mixed with the pepper, and a 6-digit passcode falls offline in minutes. Same ceiling as all data at rest today (Phase 3 above): only LUKS on /home with a long passphrase, or a TrustZone-bound secret, raises it. The vault adds nothing against W5 beyond what Phase 3 brings. |
| W6 | Root code (an agent through phone-sudo) | The pepper, the server's memory | Policy, not enforcement, as everywhere (T7, C8). |
| W7 | The Mac or the backup | The vault | The vault is encrypted on its own, inside a restic repository that is encrypted too. |

### Decisions (first cut)

1. **Store:** `~/.local/share/phone/vault.json`, mode 0600, written atomically (`shell/vault.mjs`).
   - Each item is AES-256-GCM under the vault key K, with associated data that ties it to its vault and its slot.
   - Titles, sites and user names are encrypted too.
   - Kinds: login (with an optional one-time code), passkey, note, Wi-Fi.
2. **Key:** K is random and stored only wrapped.
   - The passcode wrap's KEK = HMAC(pepper, scrypt(passcode, salt, N=2^15)), computed by phone-pin as root. The pepper is 32 random bytes in `/home/.phone-lock/vault-pepper` (phone-pin's state directory: root only, outside snapshots, rollbacks and the off-phone backup; the factory reset empties it, which makes an old vault readable only with its recovery code). The answer is null for a wrong passcode, and it counts like any `verify`.
   - The recovery wrap: a 120-bit code shown once, for a forgotten passcode.
   - Changing the passcode rewraps K. Removing it leaves the vault closed until a passcode is set again or the recovery code is used.
3. **When K is in memory:** from the first passcode the owner types after phone-server starts (an unlock with the passcode, or a confirm answered with it) until the process ends. This matches iOS's "after first unlock" Keychain class, except that a server restart also asks for the passcode once. A fingerprint never opens a closed vault: it releases nothing it could derive a key from.
4. **The Passwords app** (shell page only):
   - A confirm ("Show your saved passwords") gives a session token.
   - The list never carries a secret; reveal, edit, delete, import and the recovery code need the session.
   - Copying a password puts it on the clipboard for 60 s (the app's job).
5. **Browser** (Chromium only, through the extension, with the origin from the sender):
   - Suggestions show user names without a confirm while the vault is open, as in iOS's QuickType bar.
   - Fill, save or update, passkey creation and passkey sign-in need one confirm each, naming the site and the account.
6. **Passkeys:** the vault is a software WebAuthn platform authenticator.
   - ES256 keys made in the server, with the private key inside the encrypted item.
   - Attestation "none", sign count 0, flags UP, UV, BE and BS (BE and BS because the vault is in the backup). User verification is the confirm.
   - rpId must be the origin's host or a parent of it, https only, never a public suffix (checked here, because Chromium's own check does not run when the extension answers for `navigator.credentials`).
   - One passkey per site and account; the private key can't be written from outside.
7. **Logs:** route, caller kind and outcome only. Never a password, a user name, a site or a code; the tests check this.
8. **Other modules' secrets** (2026-11-07; the API by the ui lane, applied by the passcode lane): account passwords and Google refresh tokens from `shell/accounts.mjs` live in the vault too, in `doc.secrets`, apart from the items.
   - One AES-256-GCM box per name (`"<module>/<name>"`, 16 KB at most), with the vault id and slot as associated data. The slot is HMAC(K, "secret/" + name), so the file shows neither names nor accounts.
   - Server code only: `passwords.secrets` (ready, get, set, onOpen). No route lists, reveals or exports them; the Passwords app, the browser's fill and the audit see items only.
   - Same lifetime as K (decision 3): after a reboot, account sync waits for the first passcode unlock, then runs while the phone is locked. Settings shows "Needs passcode" meanwhile.
   - Until the vault is wired on the phone (combined wiring patch), and with no passcode set, accounts keep the 0600 `accounts.json`. Turning the passcode off moves the vault's account secrets back to that file within a minute, because the vault won't open after the next restart (decision 2). Migration writes to the vault, reads it back and compares before removing anything from the file.

### Built and not built (2026-11-06)

- **Built, Mac-tested, in the seed:**
  - `shell/vault.mjs`, 10 tests: RFC 6238 vectors, passkeys verified as a relying party would, tamper, swap and wrong-key refusals.
  - `shell/passwords.mjs`, 7 tests: callers, sessions, restart and recovery, autofill routes, passkey routes, import, and no secrets in logs.
  - Neither is wired into server.mjs yet.
- **Waits on the fingerprint lane's staged confirm set** (server.mjs, phone-pin, peer.mjs, the confirm sheet). The wiring is written down in the maintainer's unpublished notes. Until then, every confirm answers "unavailable", so nothing can be revealed or filled.
- **Not built:** the Passwords app UI, the extension's fill chip and its `navigator.credentials` shim, the keyboard bar for native apps, the Android autofill service for Waydroid, and moving Chromium's saved passwords in and its own manager off. Design and order in the maintainer's unpublished notes.

## Automations: threat model and first cut (2026-11-06)

"When this happens, if that holds, do these", as in iOS Shortcuts automations and Android Routines. Each automation is
a plain JSON file in `~/phone/automations/` that an agent or the owner writes (git: every change is in history and
undoable). It runs only after the owner approves it. The engine is `shell/automations.mjs`.

| # | Risk | What holds |
|---|---|---|
| A1 | An agent writes an automation that does something the owner didn't ask for, or edits an approved one | Nothing runs until approved. Approval is "Confirm it's you" from Settings only (the shell's WebKit by `peer.mjs`), which an agent can't pass (C2). The sheet shows the automation's sentence, and the page sends the hash of what it showed: a file swapped after the owner read it is refused. Approval binds the sha256 of the file's meaning, so any later edit turns it off until approved again. |
| A2 | An automation as a way around the lock or the agent rules | Actions are a fixed list: settings, a notification, opening an app, media control, and a wait of at most 300 s. There are no commands, no agent turns, no network and nothing that sends data. They run in process with the same rules as the routes: `open` waits for an unlocked phone, and the lock guard applies. They can do nothing an unlocked owner couldn't do with one tap in the control center. |
| A3 | Loops and storms (Wi-Fi off triggers another automation that turns it on) | For 3 s after a run, state changes trigger nothing. Each automation runs at most 6 times an hour from triggers. |
| A4 | Silent changes the owner can't trace | Every run, undo, approval, off and missed run goes in the log the Automations page shows. Each run records the values it changed: "Undo" or `until` puts them back. Log lines carry ids and outcomes only. |
| A5 | Battery | Automations never wake the phone. Time triggers missed while asleep run on wake up to 10 minutes late, and older ones are logged as missed. Wi-Fi, Bluetooth and battery are looked at once a minute, and only while an active automation needs them. |
| A6 | The approval record (`~/.local/share/phone/automations.json`) edited by code running as the owner | Policy, not enforcement (T7, C8): any process running as the phone user can write that file. Agents are told not to (AGENTS.md, at wiring). |

Built (2026-11-06): `shell/automations.mjs` with 7 tests, in the seed. It isn't wired: server.mjs is in the
fingerprint lane's staged set, so the wiring and the action mapping are written in
 The Settings page, place and sunset triggers, and Focus modes come next.

## Locked camera: threat model and first cut (2026-11-07)

Holding the lock screen's camera button opens a viewfinder on the lock surface without the passcode, as on iOS and
Android. Server side: `shell/lockcam.mjs`. Page: `ui/lock.js` (`lockCamOpen`).

| # | Risk | What holds |
|---|---|---|
| K1 | Someone holding the locked phone browses the owner's photos | While locked, every camera route goes through the session. Photo, thumb and the session list serve only files whose name date is inside the session (not later than now) and whose file was written after the session began (a clock or time zone change could make an old photo's name look new). The full list, delete, open in an app, settings and share answer 423. "Unlock for all photos" asks for the passcode. |
| K2 | The locked camera as a way out of the lock | It is drawn on the session lock surface, has no navigation and starts no app. Unlocking from it is the normal passcode or fingerprint path. |
| K3 | Code running as the owner (an agent, a Flatpak with network) watches through the camera while the phone is locked | Only the lock page can start a session: `peer.fromLocker`, by the client socket's process (both ends 127.0.0.1), never by the request. The session id is random, one at a time, never logged, and sent in the query string. The session dies at lock and unlock (the server), when the page closes it (the page closes at screen off), after 2 minutes without a ping or a request the owner made (stream frames don't count), or after 10 minutes in all. Every end stops the camera and any recording (`camera.stopAll`). The privacy indicator shows the camera while it streams. |
| K4 | Shots taken while locked go missing | They are saved to the library like any other and appear in Photos after the unlock. |
| K5 | The fingerprint light over the picture | The sensor stays off while the viewfinder is open and comes back when it closes. |

Built (2026-11-07):
- `shell/lockcam.mjs` with 5 tests, plus the viewfinder in the lock page: photo, video, flip, tap to focus, and a gallery of this session's shots. Checked headless with stubbed camera routes.
- The server.mjs and peer.mjs lines are in the maintainer's unpublished notes; both files are pinned by the fingerprint lane's staged set. Until they land, the button falls back to the passcode, as in #59.

## Emergency: Medical ID and Emergency SOS (2026-11-07, parity row A14)

This phone has no SIM, so it can't call 911 or any emergency number. Nothing on it may suggest otherwise: no Call
buttons, and no countdown to a call. `canCall` is false in `/api/emergency` until a SIM and the call audio path exist. The Emergency screen (`ui/emergency.js`) opens from the keypad's Emergency button and from Emergency SOS
(the power key pressed 5 times). It says first, in red, that no emergency calls are possible from this phone and which
numbers to dial on another phone. Then it shows what can help:

- **Medical ID:** only if the owner set one and turned on "Show on the lock screen" (off by default). The server leaves the card out of `/api/medical` and `/api/emergency` while locked otherwise, and changing it is refused while locked.
- **Emergency contacts:** names and numbers, to be dialled on another phone.
- **Position:** only a fix from the last 2 minutes, never the last known position, which could be the owner's home. Locate asks the GPS for a fresh one.
- **Light:** the flashlight, and Flash SOS, the flashlight blinking in Morse.

What a person holding the locked phone learns is what the owner chose to show. Nothing on the screen leads past the
lock. The Medical ID's contents are never logged. Built in the seed (`shell/medical.mjs` with 4 tests, the screen, Settings >
Emergency); the server, settings.js and power key lines are in the maintainer's unpublished notes.

## Security review #68 (2026-11-07, everything built on the night of 11-06)

Four independent read-only reviews before the batch push: calendar feeds and reminders, the Wi-Fi portal and the ui
lane's new modules, the passcode lane's modules, and the wiring, root helpers and backup. The full report, with every
finding and its status, is the maintainer's unpublished notes. In short:

- **Fixed in the seed** (passcode lane):
  - `peer.mjs` matched loopback connections by port only. A process binding 127.0.0.2 with the browser's source port could pass the browser check. Both ends must now be 127.0.0.1.
  - Automations: a hostile file could crash the server through inherited keys (`constructor`). An approval now binds what the owner read. Run and undo by hand are Settings only. The rate limit no longer lives in an evictable log.
  - Messages: reading, deleting and retrying are Settings only. Sending to a new number always asks, from the app too, and the sheet shows the start of the text.
  - The locked camera: ownership needs the file time too; the session id moved to the query string (a POST body read twice hung capture); a session end stops the camera; a ping keeps a long video alive.
  - Passwords: a subdomain's save offer no longer overwrites the parent site's entry; recovery is now possible (`/api/passwords/recover`); AES-GCM tags must be 16 bytes.
  - Medical ID: Settings only for changes, and only the shell, lock and overlay pages get the card (with the wiring).
  - The Emergency screen showed the GPS engine's `fix`, which has no age; it now uses the last fix and requires it to be 2 minutes old or less.
  - The backup: per-run rest-server credentials over stdin, `--private-repos` and a size cap; a pinned host key; a prune that refuses future-dated snapshots and keeps drill-verified ones; restore ids checked; a 0700 staging folder; the drill runs git without hooks and refuses symlinked metadata.
- **Fixed in the wiring**:
  - Automations can't change Wi-Fi or Bluetooth, or open an app, while locked.
  - A passcode change opens a closed vault first.
  - A damaged vault pepper is an error, never replaced.
  - Ending a locked camera session needs its id.
  - The Medical ID gets the caller kind.
- **Fixed by the ui lane** (2026-11-07; the uncaughtException safety net and the power menu's caller kind ride the wiring patch): the calendar feeds (unbounded download, internal-address fetches, a refetch loop, recurrence cost); the recorder (an unguarded write that crashes the server, plus `uncaughtException` handling); the Wi-Fi portal opener (it uses the network's redirect target); Wi-Fi password sharing (it trusts the passcode flag file alone); the power menu (the nonce on the event stream, the power key matched by device name); the privacy dot (it trusts stream names); the power menu's Emergency panel (the same `fix` freshness bug).
