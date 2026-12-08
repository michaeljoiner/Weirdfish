# Notifications: stacks and duplicates

2026-11-21. How notifications are grouped, how a repeat is told from a new one, and what the shade and
the lock screen show. The daemon and its socket are in docs/SHELL.md, the routes in docs/API.md.

## What was wrong (from the phone, 2026-11-21)

`~/.local/share/phone/notifications.json` held 5 active and 200 closed notifications. The repeats in it:

| Source | What happened | Cause |
|---|---|---|
| Instagram web app (Chromium, D-Bus) | the same text three times in 0.5 s (ids 4103, 4105, 4106), and again 24.4 h after a copy that was still in the shade (4054, 4055 against 4105, 4107) | Chromium sends no tag and a new id for each; the page and the web app window both fire, and the site shows its notifications again when the browser starts |
| Messages (API) | one text twice, 4 s apart, under two thread tags | two receive paths gave one message two thread ids, so the tag did not replace |
| Waydroid updater, Computer | the same text 1 to 50 min apart | real repeats, left alone in #294; merged since #310 (below) |

So tag and id replacement worked, and everything without a tag got through. The fix is at the intake in
`shell/notifyd.py`, not in the pages.

## Data model

Three fields are added to a notification (all optional, the state file stays version 2):

- `thread`: the conversation inside the app. The sender's own (`x-phone-thread` hint, `thread` on
  `/api/notifications/send`), else the title in lower case with white space folded, at most 80 characters.
  A chat's title is the person or the group, so this stacks a conversation without the app's help.
- `dup`: the duplicate key, 12 hex characters of SHA-1 over app id, site host and the folded title and body.
  None when it has no words.
- `seen` and `repeats`: when it was last delivered, and how many deliveries were merged into it.

Which notification a delivery lands on, in order:

1. `replaces_id` of an active or snoozed one.
2. The same app and tag.
3. The same app and `dup`, last seen inside the window: 10 s for any sender, 72 h for a site (Chromium and the
   shared web apps) while the first one is still in the shade. With no tag on the new one and none on the one in
   the shade, there is no window: the same words from the same app are the same notification for as long as it is
   in the shade. Critical ones only merge inside 10 s. Calls and progress bars never merge. A sender can opt
   out with `nodup` on the API.

A merge by rule 3 keeps the id, the place in the list (`updated`), the time and the read mark, makes no sound, no
buzz and no banner, and is logged (`notifyd: dup: ...`). Chromium gets the old id back, so a tap still reaches the
site (the tap path in `notifications.mjs` is unchanged). At start, stored copies from before are dropped the same
way (`drop_stored_dups`). A notification the owner already dismissed is never used to swallow a new one: a repeat
after a dismissal shows again.

`POST /api/notifications/clear` takes `appId`, `thread` and `ids` together or alone. A swiped stack sends its ids,
so one that arrived during the swipe stays.

## #310: four "System update available"

The Waydroid updater (the LineageOS updater app inside Android, appId `waydroid.org.lineageos.waydroidupdater`)
posts "System update available" about every 17 minutes over D-Bus, with a new id, no tag and a "default" action.
Two things let the copies pile up:

- `notify()` named both the duplicate key and the action loop's variable `key`, so a notification with actions
  stored its last action key ("default") as its `dup`, and no later copy matched it. The loop variable is `akey`
  now, and `backfill` computes every stored `dup` again at start.
- Rule 3 only merged inside 10 s for senders other than sites. Untagged ones now merge at any age (above).

The four stored copies collapse into one at the next start of phone-notifyd (`drop_stored_dups`). The updater itself
is Android's; turning it off is the owner's choice (it is a package of the Waydroid image).

## Stacks

`shell/ui/notif-stacks.js` is the one model for both screens (pure, tested in `shell/test/notif-stacks.test.mjs`):

    stackModel(items, { expanded, gone, flat }) -> [group]
    group  = { key, appId, app, items, multi, open, crit, more, rows }
    row    = { kind: "card", n } | { kind: "thread", key, title, items, open, more, cards }

- A group is an app. Critical groups first, then by the newest notification.
- A collapsed group with several notifications shows the newest card and `+N`.
- An open group lists its threads, newest first. A thread with several notifications is a stack of its own (newest
  card and `+N`) until it is opened. A group that is one thread opens straight to all of its cards. The only group
  in the list is open.
- `expanded` holds group keys and thread keys (`appId` + U+0001 + thread). It lives for the page's life.
- `flat` (the lock screen) has no thread level: an open group lists every card.

## UI states

Shade (`overlay.js`):

| State | Shows | Tap | Swipe |
|---|---|---|---|
| one notification of an app | card with icon, app, time, title, two lines of text | opens it | dismisses it |
| collapsed group | header (icon, app, count), newest card, `+N` pill, two edges behind | card, header or pill: expands | dismisses the group |
| open group | header, threads and cards | header: collapses; card: opens it | card: dismisses it |
| collapsed thread in an open group | newest card, `+N` pill | card or pill: expands | dismisses the thread |

Clear all (with its 5 s Undo) and the header's clear button are as before. Only the cards on screen are built:
a collapsed stack of 20 is one card until it is opened.

Expand and collapse: the rows after the stack are moved with a transform from where they were to where they are
(positions read before the change and in a ResizeObserver after layout, so no layout is forced), 220 ms; new cards
fade and settle in over the same time. Transform and opacity only. With Reduce motion they switch at once.
After a change the shade still measures once for "Show more" and once for whether the list fits (as before #294),
and the lock screen refits its list (`fitNotifs`): one pass per tap, none per frame.
On the lock screen the cards that do not change on an open or a fold stay in the page, so their glass and icons are
not built again. Each tap logs one line: `stack open|fold` in the phone-shell journal, `locker: perf lock stack
open|fold` in the phone-locker journal (frames, ms, first frame, longest gap, late frames).

Lock screen (`lock.js`): the same groups with `flat`. A collapsed stack is one row with `+N`; a tap opens it in
place, a tap on a row of an open stack unlocks and opens that notification, a swipe on a collapsed stack dismisses
all of it. With "Hide notification content" on, or for an app not shown on the lock screen, a stack says only
"N notifications" and its rows say "Notification".

## Checks

- `python3 shell/test/notifyd_dedupe_test.py` (keys, windows, stored copies; the daemon cases need Linux).
- `node --test shell/test/notif-stacks.test.mjs`, and `shell/test/webapp-notif.test.mjs` for the tap path.
- Harness: `port/tools/harness/run --only 450 --state notif-stacks` (shade and lock, collapsed and open; shots
  `notif-stacks-shade-collapsed|open|thread`, `notif-stacks-lock-collapsed|open|hidden`).
