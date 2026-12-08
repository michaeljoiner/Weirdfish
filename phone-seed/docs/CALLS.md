# Calls: the Phone app, the call framework, Google Voice

The phone has one place for calls, like Android's Telecom and iOS's CallKit. Calling apps (Google Voice today) are
providers: they report their calls to the call framework in phone-server, and the framework does the rest the same way
for every app. It rings, shows the call over the lock screen, keeps the history, picks the earpiece or the speaker,
turns the screen off at the ear, pauses music, keeps the phone awake and puts a green pill with the timer in the
status bar. The Phone app (apps/phone) is the dialer and call screen on top of it.

| Piece | File |
|---|---|
| Call framework, providers, history, routes | `shell/calls.mjs` (`/api/calls`, the `call` event) |
| Phone app: Keypad, Recents, Favorites, Contacts, Voicemail, call screen | `apps/phone/` |
| Google Voice bridge on the page | `config/chromium-webapp/voice-call.js` (content script), `bg.js`, `bar.py` |
| Call notifications from Chromium | `shell/notifyd.py` (`is_call`) |
| Lock screen call screen and in-call card | `shell/ui/lock.js` (`lockCall`), `shell/ui/lock.css` |
| Status bar pill | `shell/ui/callpill.js` (home), `shell/phone-shell.py` `StatusBar.sync_call` (over apps) |
| Contacts | `shell/contacts.mjs` (the address book, kept on the phone; `bin/phone-contacts` reads evolution-data-server once for the first import) |
| Background and CPU | `shell/memd_policy.py` (`no_freeze`, `wants_limits`), docs/MEMORY.md |
| Voice permissions | `/etc/chromium/policies/managed/phone.json` (port: `rootfs/overlay`, `tools/push-overlay`) |
| Assistant: "call 555 1212", "call mom" | `shell/assistant-intents.mjs` (`call`), `shell/assistant.mjs` |

## Using it

- **Phone app.** Five tabs. Keypad: long press 0 for +, the delete key clears on a long press, Call with an empty
  field fills in the last number dialled; while you type, T9 matches contact names (2 = ABC and so on, any word of the
  name) as up to three chips above the number, and "+ Contact" saves a typed number. Recents: All or Missed, calls from
  the same number in a row share a row with a count, the red dot marks missed calls you have not looked at, the Recents
  tab shows a count of unseen missed calls, "i" opens the call details (every call with that number, with time and
  length; for a stranger: Create new contact, Add to existing contact, Copy number), Edit deletes rows, Clear empties it.
  Favorites: contacts with the star (+ picks one). Contacts: search by name, number, email or company, A-Z index to drag
  along, a contact card (Call, Message, Email, Favorite, every number and email, address, birthday, notes, recent calls,
  Share contact, Delete), add and edit (several numbers and emails with types, photo from the Photos app), the menu
  imports a vCard from Downloads (receive one with Share), exports all as one .vcf and shares it, or adds what the old
  address book held. Voicemail: your carrier's voicemail is your voicemail number.
- **The Phone app is the SIM's dialer** (owner 2026-11-27, as on Android and iOS). Call, from the Keypad, Favorites,
  Contacts or the assistant ("call mom"), goes over the mobile network; Message opens Messages on that number; Email opens
  Gmail's compose page. Nothing falls back to another calling app, and the Phone app never points to one (owner):
  under the Keypad it says the SIM's state ("Connected to <carrier>.", "No SIM card.", ...) and then "Calls over the
  mobile network aren't supported on this phone yet, and emergency calls (911) can't be made." (KNOWN-ISSUES.md: no real
  call has been made). Without a SIM a dial is refused with that reason (`code: "no-mobile"`).
- **Other calling apps place calls in their own app** (Google Voice from voice.google.com). Their calls still go through
  the framework: they ring here, use the call screen, the lock screen card and the pill, and land in Recents with the
  app's name under the row. Calling a Recents row back uses the app the call came through when it can still dial
  (Voice from Recents goes back through Voice), and the SIM otherwise, like Android's Telecom and iOS's CallKit recents.
- **With a SIM** (2026-11-26, not yet tried with a real card, docs/MODEM.md): mobile calls ring here with the caller's
  number and can be answered, declined and ended. Mobile call sound (shell/callaudio.mjs, docs/MODEM.md "Call audio") is
  proven in loopback only; the screens do not say so (owner, 2026-11-27). Emergency numbers are refused through every
  provider with the reason (docs/MODEM.md).
- **Contacts are kept on the phone**, not in evolution-data-server (GNOME Contacts is gone). `shell/contacts.mjs` owns
  `~/.local/share/phone/contacts.json`; evolution-data-server is still installed and is read once, the first time
  the file does not exist, and on request from the Contacts menu (`bin/phone-contacts`, contacts with a number only).
  The call framework takes names from the same book (history, the call screen, notifications and the assistant's "call
  mom"); its old `favorites` list moved into the book as favorite flags the first time. Nothing syncs anywhere.
- **Placing a call** (`POST /api/calls/dial`) uses the `cellular` provider unless the caller names another one; a named
  provider that can't dial is refused, never swapped. Voice, when named, dials through its page when it is open and signed
  in, else the Voice app opens on Google's own new call link with the number filled in, and the bridge presses Call.
  Dialling needs an unlocked phone.
- **A call coming in** rings: the screen comes on, the motor buzzes every 2 s, a ringtone plays unless the app rings
  out loud itself, for at most 60 s. The ringtone, its volume and the mode come from Settings > Sound (shell/sounds.mjs): in Vibrate it only buzzes, in Silent it neither buzzes nor rings (the banner still shows). On the lock screen it is a full screen with Decline and Answer. Unlocked, a banner
  "Phone" with Decline and Answer stays up; a tap on it opens the call screen. Do Not Disturb keeps it silent: no ring,
  no banner, the call still shows. A second call during a call buzzes once.
- **In a call** the call screen (Phone app) has Mute, Keypad, Speaker, Hold and End, the caller and a timer. The lock
  screen shows a card with the same controls except Hold. A quiet notification has End, Speaker or Earpiece, Mute.
  The status bar's clock turns into a green pill with the timer; a tap opens the call screen.
- **Missed calls** go to Recents and get a "Missed call" notification with Call back, unless the app posted its own.

## The framework

Call states: `ringing` (incoming), `dialing` (outgoing, not answered yet), `active`, `held`, `ended`. Each call has a
provider, a direction, the number and name as the provider gives them, `muted`, `held` and `caps` (which of answer,
decline, hangup, mute, hold and dtmf the provider can do for this call). History records `missed`, `declined`,
`incoming` or `outgoing`, with the time and duration, in `~/.local/share/phone/calls.json` (with the favorites; not in
snapshots, so an undo keeps them).

While any call is live (dialing, active or held):
- **Sound.** Earpiece by default (`callRoute` in settings.json: `earpiece` or `speaker`): `Speaker Left Amp Switch` off
  (0x34, the bottom speaker) and `Speaker Right Profile` receiver (0x35, the top amp, which is the earpiece: measured
  2026-10-30, audio lane), the receiver mode stock uses for the handset, about 14 dB under its speaker mode. The same
  switch is the UCM `Earpiece` device (card profile "HiFi (Earpiece, Mic)"). Speaker puts both amps back. When the last call ends the speakers come back. The microphone is AMIC1 (docs/HARDWARE.md); Chromium's WebRTC
  echo canceller runs on it.
- **Proximity.** During an earpiece call the framework claims the proximity sensor (iio-sensor-proxy through
  `monitor-sensor --proximity`; `callProximity: false` turns it off). Near the ear it locks the phone and turns the panel
  off; away from the ear the panel comes back on the lock screen's call card, which has every call control. Locking is
  what keeps a cheek from pressing anything; the call card needs no PIN. Released when the call ends or goes to Speaker.
- **Awake.** A sleep inhibitor (`phone-call-inhibit`, a user unit). phone-idled also holds for any capture.
- **CPU.** phone-memd gives an app with a capture stream no background CPU limits: in a loopback test the
  browser ran with `cpu.uclamp.max` back to max and every core allowed while it was off screen.
- **Media.** MPRIS players that were playing are paused (`playerctl`) and resumed after the call.
- **Status bar.** `$XDG_RUNTIME_DIR/phone-call` (`{since, name, state}`) while a call is live; phone-shell's native
  status bar shows the green pill from it, the home page's from the `call` event.

### Providers

A provider reports calls and takes actions. Two kinds:

- **Built in:** `voice` (below), and `cellular` from shell/cellular.mjs (`calls.addProvider(p)`, `calls.removeProvider(id)`, `calls.report(b)` with the HTTP report shape; a provider's `dial()` may return `key`, so its later reports find the dialled call).
- **Programs over HTTP:** `POST /api/calls/provider/register {provider, label, canDial}`, then
  `POST /api/calls/provider/report {provider, callId, state, direction?, number?, name?, muted?, held?, caps?}` on every
  change. Actions come back as `call-action {provider, callId, action, arg}` events on `/api/events` (answer, decline,
  hangup, mute `arg` true or false, hold, dtmf `arg` digits, dial `arg` number with `callId` null). The provider
  reports the new state after it acted. `POST /api/calls/provider/unregister {provider}` ends its calls. Registrations
  live in memory: a provider registers again after a phone-server restart.

What can be a provider, and what works today:

| Provider | State |
|---|---|
| Google Voice (web app) | Works: page bridge, notification and capture fallbacks (below) |
| SIP (`baresip` 4.6 is in Arch's extra repository, not installed) | Not built: it needs a SIP account and server, which the owner does not have. The slot is the HTTP provider above: a small daemon would run baresip's control interface, register as `sip`, and report and act on calls. Audio would go through PipeWire like Voice's |
| Cellular (ModemManager) | Built 2026-11-18 (modem2), extended 2026-11-26, untested with a SIM: `shell/cellular.mjs` adds a built-in provider `cellular` ("Mobile network") through `calls.addProvider` when ModemManager's modem has a usable SIM, and removes it when the SIM goes. It follows ModemManager's Voice calls on every bus signal (`mmcli --voice-list-calls`): ringing-in and waiting are ringing, dialing and ringing-out dialing, active, held, terminated ended; Answer, Decline, End and keypad digits run `mmcli -o CALL --accept|--hangup|--send-dtmf`, then re-read. No Mute or Hold. It dials (`mmcli --voice-create-call`, `--start`) whenever the phone has the voice path, and it is the Phone app's only dialler (2026-11-27; `settings.cellularCalls`, `POST /api/cellular/calls` remain for tests). While a call is active or held, `shell/callaudio.mjs` switches the ADSP voice path on (VSID 0x11C05000) and `setRoute` sets its volume for earpiece or speaker. US carriers need VoLTE (81voltd) for a call at all. Checked with the fake modem (`bin/phone-fake-modem`, docs/MODEM.md): ring, banner, lock screen call card, answer, keypad, speaker, end, Recents, and the voice path in loopback. Never shut the modem down to test this (docs/POWER.md) |
| Fake (`test`) | Used for the tests below through the HTTP provider routes. The fake modem (`bin/phone-fake-modem`) drives the `cellular` provider itself |

## Google Voice

Google Voice is the web app voice.google.com (`apps/voice`, tile "Voice") in the Browser's shared profile, so it uses the
Browser's Google login (docs/BROWSER.md). Only the owner signs in. The release image does not preinstall the tile; the owner adds voice.google.com with Add to Home Screen, and the call framework works as before.

### Permissions

The managed Chromium policy grants https://voice.google.com, for every profile and without a prompt,
`AudioCaptureAllowedUrls` (microphone), `NotificationsAllowedForUrls` and `AutoplayAllowlist` (it may ring without a
tap). Chromium 153 supports all three. Checked 2026-10-27 in a headless throwaway profile on
https://voice.google.com/manifest.json: microphone and notifications went from `prompt` to `granted`, `getUserMedia`
from NotAllowedError to a live track from "Built-in Audio Microphone", and `audio.play()` without a tap from refused to
allowed. Other sites still ask. The camera is not granted.

### Three sources for a Voice call

1. **The page bridge** (`voice-call.js`, a content script of the Browser's own extension, on https://voice.google.com/*
   only). It finds Voice's call controls by their accessible names (Answer, Decline, End call, Mute, Hold, the dial pad,
   Call), reads the caller's name and number and the call timer from the panel that holds those buttons, and reports
   `{state: none | ringing | dialing | active, name, number, muted, held, caps, signedIn}` through `bg.js` to
   `POST /api/calls/provider/voice` (phone-server accepts this extension's origin on that route only). Actions come
   back through the browser bar's socket (`{"call": {...}}`, `bar.py` passes it to `bg.js`) and the bridge presses
   Voice's own button. It sends a heartbeat every 15 s, so the framework knows it is alive and signed in.
   Privacy: it reads only the call panel. It never reads messages, the contact list or the history; past 600 characters
   an ancestor is no longer the call panel and nothing is read.
2. **Voice's notification.** Chromium posts Voice's notifications, and phone-notifyd marks one as a call when it has an
   Answer button or says "Incoming call", "is calling", "calling you" or "call from" (and not missed, voicemail, ended or
   declined). That notification stays quiet. With the bridge silent (signed out, Google changed the markup, page
   discarded) the framework rings from it, Answer and Decline run its buttons (else its tap action, or a dismiss), and
   its closing ends the call. With the bridge alive it waits 2.5 s for the page's report first.
3. **Capture.** A Chromium capture stream while the Voice window is open, with no live Voice call, is a call too
   (`pactl subscribe`, no polling). It ends when the capture ends. Mute then works on PipeWire's stream; End needs Voice.

The page's report takes over a call the fallbacks started. A call from the page lasts until the page says none.

### Keeping Voice able to ring

phone-memd never freezes the browser while a Voice window is open (`no_freeze`), and neither phone-memd's low memory
trim nor Chromium discards a voice.google.com page (`bg.js`); see docs/MEMORY.md. The whole shared browser keeps running
then. A signed-out test page of the Voice class used 6% of a core and 430 MB off screen; the signed-in cost is not
measured yet. Close the Voice window from the switcher and the browser freezes as before (no calls then).

### Screen off on battery: the phone is asleep

The phone suspends 5 s after the screen goes off on battery (docs/POWER.md), and NetworkManager disconnects Wi-Fi before
every suspend. Nothing reaches Voice then. The WCN6855 firmware supports Wi-Fi wake (`iw phy phy0 info`: wake on
disconnect, magic packet, 22 patterns of 134 bytes, GTK rekey failure, network detection), but the chip's PCIe WAKE#
(gpio96) is not wired in our devicetree; the one try (kernel #84) hung the boot, and a WoWLAN suspend on #83 stayed
associated without waking on a magic packet (kernel drafts D8). That is kernel work.

The options, from docs/POWER.md (screen off and awake 1.28 W, suspend 40 to 130 mW, a full battery about 8.6 Wh):

| Option | Calls, screen off, on battery | Texts | Battery cost |
|---|---|---|---|
| Suspend (today) | missed; shown on the next wake | next wake | none |
| On a charger | ring | at once | none from the battery |
| Hold awake while Voice is open | ring | at once | about 1.3 W plus the browser, a full battery in about 6 h |
| Maintenance wake every 30 min (`phone-doze-wake.timer`) | missed | within 30 min | about 9% a day |
| Forward in Google Voice's settings | ring on another device | by email | none on this phone |
| Kernel Wi-Fi wake | ring, like Android | at once | close to suspend; not built |

The suspend policy is unchanged; the choice is the owner's.

## Tested (2026-10-27, without the owner's account, no real calls)

- Fake provider `test` over the HTTP routes, phone locked, on USB power: a ringing report woke the screen from the
  always-on view into the full call screen (screenshot), `pw-play` played the ringtone; Answer sent `call-action answer`;
  the active report set the earpiece amps (Left receiver, Right off), started the inhibitor, the proximity watcher, the
  status file and the lock screen card (screenshot: Mute, Keypad, Speaker, End, timer); mute, dtmf, hold and
  speaker/earpiece each sent their action or switched the amps; the ended report restored the speakers and removed
  the inhibitor, watcher and status file; History had `incoming 0:21`. A ringing report that ended unanswered became
  `missed` with a "Missed call" notification.
- Voice's notification path: a notification made to look like Voice's (Chromium, `phone-browser`, first body line
  voice.google.com, Answer and Decline buttons) rang through the framework, with Voice's own copy quiet; Decline ran its
  Decline button and History said `declined`.
- The bridge script against a mock call panel in headless Chromium: idle `none`, then `ringing` with the right name and
  number, Answer pressed "Answer call", then `active` with caps hangup, mute, hold, dtmf; mute, keypad digits and End
  pressed the right buttons; the panel's removal reported `none`. A first version climbed past the panel and read
  page text; the 600 character rule fixed that.
- The bridge in a real Chromium with the extension: a signed-out voice.google.com page reported to phone-server
  (`voice.bridge` true, `signedIn` false); a foreign Origin on that route gets 403.
- Capture path: a WebRTC loopback page (microphone through two RTCPeerConnections, a quiet tone) in a window of the
  Voice class started a `voice` call from `capture`; phone-memd showed `capture` true and no limits (`cpu.uclamp.max`
  max); mute muted Chromium's PipeWire stream; closing the window ended the call.
- Earpiece route (loopback, first session): a 1 kHz tone at the bottom microphone measured 25 and 78 on the receiver
  route against 624 on the speakers. That route used the wrong amp (0x34); 2026-10-30 the audio lane measured 0x35 as the
  earpiece (30x louder than 0x34 at AMIC1, the mic next to it) and calls.mjs switched to it.
- Phone app rendered at the phone's size in headless Chromium: call screen, Recents, Keypad (screenshots). Test history
  was cleared afterwards.

Not tested: real Google Voice markup (the bridge's labels are a best guess), dialling (refused while locked, the phone
stayed locked), the native status bar pill on screen (it shows over apps, unlocked), the proximity sensor at an ear.

## Owner checklist (after signing in)

1. Open Voice and sign in. No permission prompt should appear.
2. Open Phone, type a number you can answer, tap Call. Voice should place it; the Phone call screen shows "Calling",
   then the timer. You should hear the far side in the earpiece. Try Speaker, Mute and the keypad, then End.
3. With Voice open in the background, call your Voice number from another phone. The phone should ring with Decline and
   Answer; Answer, talk, hang up from the Phone call screen.
4. Plug in the charger, lock the phone, call again: the full call screen should come up over the lock. Answer there;
   the phone stays locked and the card has Mute, Keypad, Speaker and End. Hold the phone to your ear: the screen
   should go off, and come back when you lower it.
5. Let a call ring out: Recents shows it in red, with a Missed call notification.
6. Say "call" and a number to the assistant with the phone unlocked; locked, it should ask you to unlock.
7. Tell an agent what did not work. `journalctl --user -u phone-server | grep calls:` shows call states and button
   presses (no message text).
