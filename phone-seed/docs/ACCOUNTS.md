# Accounts: contacts, calendars and reminders synced with a server

Settings > Accounts keeps the phone's Contacts, Calendar and Reminders in step with a server, both ways (reminders
lists since then). Built by the ui lane
(2026-11-07). Code: `shell/accounts.mjs` (accounts, sync engine, Google sign-in), `shell/dav.mjs` (the
WebDAV client), the `dav` hooks in `shell/contacts.mjs` and `shell/calendar.mjs`, the page `shell/ui/settings-accounts.js`.

## Kinds of account

| Kind | What it is | Sign-in |
|---|---|---|
| Other (`dav`) | Any CalDAV and CardDAV server: Nextcloud, Fastmail, iCloud, mailbox.org, Radicale, Baikal | User name and password. iCloud and Fastmail need an app password made on their site. |
| Google (`google`) | Google Contacts over CardDAV, Google Calendar over CalDAV | OAuth in the browser (Google's own page). The phone keeps the refresh token only. |

Server addresses: `https://` anywhere, `http://` only on the home network (a private address or a `.local`, `.lan`,
`.home.arpa` name), since Basic auth sends the password with every request. The address can be the server's root (the
phone looks up `/.well-known/caldav` and `/.well-known/carddav`) or the URL the provider gives for calendar apps.

### Google needs an OAuth client of the owner's own

Google only signs in apps it knows. Once, in Google Cloud Console:

1. Make a project, turn on the **CardDAV API** and the **CalDAV API**.
2. OAuth consent screen: type External, add the owner's Google address as a test user.
3. Credentials: create an OAuth client ID of type **Desktop app**.
4. Settings > Accounts > Add account > Google: paste its client ID and client secret.

Then "Continue" opens Google's sign-in in the browser. The answer comes back to a one-off listener on
`http://127.0.0.1:<random port>` (the loopback redirect Google allows for desktop clients), with PKCE and a state check.
The listener closes after one answer or 10 minutes. Scopes: `openid email`, `carddav`, `calendar`.

Not tried against Google itself yet: the test suite runs the whole flow against a stand-in token endpoint and a proxy in
front of Radicale that takes Bearer tokens. Endpoints: CardDAV `https://www.googleapis.com/.well-known/carddav`, CalDAV
`https://apidata.googleusercontent.com/caldav/v2/<email>/user` (overridable with `PHONE_GOOGLE_*` in the server's env).

## How a sync goes

Per collection (an address book, a calendar):

1. Deletions made on the phone are deleted on the server, with `If-Match`. If the server's copy changed meanwhile it is
   kept, and comes back in step 2.
2. Changes on the server: `sync-collection` with the last sync token (RFC 6578); without one, or when the server refuses
   it, every member's ETag (PROPFIND Depth 1). Changed objects come in one multiget and replace the phone's copy.
3. Changes on the phone go up with `PUT`: `If-Match` the ETag it was based on, `If-None-Match: *` for a new one.

When an object changed on both sides, **the server's copy wins** (412 on the PUT, or a changed ETag in step 2 for an
object edited here). The server log line says how many: `accounts: <name>: N changed on both sides, kept the server's copy`.

When: 8 s after a change on the phone, every 15 minutes, on Sync now, and once at server start. After a failure it waits
5 minutes, doubling up to 2 hours. A refused password or a revoked Google sign-in stops the account until the owner
signs in again on its page.

### What is kept that the phone does not edit

The phone stores the server's copy (`sync.raw`) and on upload rewrites only what changed:

- Contacts: the phone edits name, organisation, phones, emails, one address, birthday, note, favourite and photo.
  Everything else (title, websites, nicknames, IM, groups, labels, a photo by link) goes back as the server had it. A
  structured address stays structured unless the address was edited here.
- Events: only the changed parts of the main VEVENT are rewritten (summary, location, notes, times, repeat rule, the
  alarm). Attendees, organizer, time zones, other alarms and changed times of a series stay. A new time bumps SEQUENCE.
- New repeating events are written with `TZID=<the phone's zone>` (wall-clock time across daylight saving), single
  ones in UTC. No VTIMEZONE is added; Google, Nextcloud and Radicale accept IANA zone names without one.

### Calendars

Each calendar the account lists becomes a calendar of kind `dav` in the Calendar app ("From <account>"), editable unless
the server says read-only. It cannot be deleted from the Calendar app (hide it, or turn Calendars off for the account).
A changed time of a repeating series (RECURRENCE-ID) shows as its own event, read-only; the series skips that time.
Editing a series edits all of it. A first alarm (`TRIGGER` before the start) becomes the event's reminder.

### Contacts

Every address book of the account syncs. Contacts made on the phone go to the account picked under "New contacts"
(the first account with contacts, by default; "This phone only" keeps them local), into its first writable book.
Turning Contacts off for an account removes its contacts from the phone (they stay on the server). Removing the account
asks whether its contacts stay on the phone as local contacts.

### Reminders

A CalDAV collection that lists VTODO among its components becomes a list in the Reminders app ("From <account>"). A
calendar that takes both events and to-dos (Nextcloud's, Radicale's) is a calendar and a list at once; each side ignores
the other's objects and remembers them, so they are not fetched again. The phone edits title, notes, due date and
time, done, priority (iCalendar 1 = High, 5 = Medium, 9 = Low, as Apple maps them) and its flag (`X-PHONE-FLAGGED`);
repeats, subtasks (RELATED-TO), alarms and categories go back as the server had them. A due date with a time is
written in UTC, one without as a date. Lists cannot be made or deleted from the phone yet (make them on the server);
an account's list cannot be deleted in the app, and a read-only one takes no changes. Google has no to-dos over CalDAV
(Google Tasks is a separate API), so Google accounts show no Reminders switch. Turning Reminders off for an account
removes its lists from the phone.

### Sync tokens

Each collection keeps its sync token in `accounts.json` (`cols`). A token the server no longer knows (RFC 6578 answers
403 valid-sync-token; Radicale does this) means one more sync-collection without a token, which lists everything; only
a server that refuses sync-collection itself falls back to PROPFIND for good. A 403 is never read as a wrong password
except during discovery. A sync asked for while one runs (a change, Sync now) runs once more after it.

## Storage

`~/.local/share/phone/accounts.json`, mode 0600: the accounts, their state and sync tokens. Not in snapshots
(`~/.local/share/phone` is excluded), so an undo does not bring back a removed account. Contacts keep `sync` in
`contacts.json`; events keep `sync` in `calendar.json`; deletions waiting for the next sync sit in their `gone` lists.

Passwords and Google refresh tokens go into the Passwords vault (`shell/passwords.mjs` `secrets`, `vault.mjs`
`sealSecret`), one AES-256-GCM slot per account named `accounts/<id>`. The slot's key in the file is an
HMAC of that name under the vault key, so the file shows neither names nor secrets, and the Passwords app, the
browser's fill and the audit never list these slots.

- When: the vault key is in memory from the first passcode unlock after the server starts until it stops (iOS's "after
  first unlock"). Sync keeps running while the phone is locked, but after a restart it waits for that first passcode
  (the account shows "Needs passcode"). A fingerprint unlock alone does not open the vault.
- The file holds a secret only while the vault cannot take it: no passcode is set (the vault never opens then), or the
  secret arrived while the vault was closed. The next open moves it in: write to the vault, read it back and compare,
  and only then strip it from the file.
- Turning the passcode off moves the secrets back into the file (within a minute), since the vault would not open
  after the next restart.
- Removing an account while the vault is closed leaves its id in `vaultGone`; the next open clears the slot.
- Google access tokens are never written anywhere. The Google OAuth client secret stays in the file: Google treats a
  Desktop app's secret as not confidential.
- The API never returns a password or a token.

## API

Through `shell/contacts.mjs` (server.mjs is pinned; contacts hands `/api/accounts*` over). Changes are refused while the
phone is locked.

- `GET /api/accounts` -> `{ok, accounts:[{id, kind, name, user, server, contacts, calendars, books:[{name, count}], calendarCount, reminders, listCount, lastSync, error, signin, syncing, waiting}], newContacts, google:{ready}}`
- `POST /api/accounts/add {url, user, pass, name?, contacts?, calendars?}` signs in and finds the home sets first, then
  syncs in the background. Errors say what was wrong (password, address, nothing found).
- `POST /api/accounts/update {id, name?, contacts?, calendars?, reminders?, pass?}`
- `POST /api/accounts/remove {id, keep?}`
- `POST /api/accounts/new-contacts {id|null}`
- `POST /api/accounts/sync {id?}` syncs now and answers when done.
- `POST /api/accounts/google/client {clientId, clientSecret}`, `POST /api/accounts/google/start` -> `{ok, url}` (open it
  with `POST /api/open {url}`).
- Event `{type:"accounts"}` when an account or its state changed.

## Testing on the Mac

the maintainer's unpublished notes runs Radicale from a venv there (users `owner:secret`, `other:other`, loopback only):
`PORT=5233 STORE=$PWD/store-test start.sh fresh`, then
`PHONE_TEST_DAV=http://127.0.0.1:5233 node --test shell/test/accounts.test.mjs`. Without `PHONE_TEST_DAV` only the
offline checks run. The harness state `accounts` shows the page with fixtures.

## Not done

Making or deleting reminders lists on the server (MKCALENDAR), Google Tasks, contact groups, editing one time of a series, a VTIMEZONE for new repeating events,
secrets in a keyring instead of the 0600 file, a sync of only the visible date range for very large calendars.
