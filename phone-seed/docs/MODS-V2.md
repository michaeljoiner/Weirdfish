# Mods v2 (design)

Status: design only, 2026-11-21. Nothing here is built yet. What is built today is in docs/MODS.md: CSS
mods on the home, overlay and lock pages, with safe mode and the Mods app. The implementation steps are at the end,
each with its board task number.

## The goal

Mods are the reason to pick this phone. The owner says what they want, an agent in the Agents app or in Terminal makes
it, and the change is theirs: it has a name, a switch, a reason it exists, and it is still there after every OS update.

Three promises follow from that:

1. A mod can change anything an agent could change by editing the OS: the look, the behaviour of a screen, the server,
   the native shell, the compositor config, and it can add new pieces (tiles, widgets, voice commands, agent tools,
   background jobs). If a request can only be met by a stock edit, that is a gap in mods and gets a hook or a slot.
2. The stock OS in `~/phone` stays byte for byte what we ship. Mods live in `~/.local/share/phone/mods` and are laid
   over stock when a file is served or a program starts. So an update never collides with a mod's files, and
   "Stock look" always gives the owner the phone as shipped.
3. A mod never costs the owner their phone. Whatever a mod breaks, the phone notices, switches that mod off, says why
   in plain words, and keeps working.

The second promise matters more than it looks. Today `bin/phone-shell-update` only fast-forwards: a local commit or an
edited file in `~/phone` stops it with `state=diverged` or `dirty`. Every stock change an agent makes on the phone
takes that phone off the update path. Mods are how the owner customizes without paying that price.

## The kinds

A mod is a folder with a manifest and one or more parts. Most mods have one part. A bigger mod can carry several (a
new control center tile is often a script part plus a css part, sometimes a service part).

| Part | What it is | Reach | Owner's OK |
|---|---|---|---|
| `css` | Style rules | Shell pages, apps built on app-kit, the native status bar | None |
| `script`, access `sandbox` | A module in a closed frame that talks to the page through the hook API | The hooked parts, slots, events, reads and actions it has permission for | A tap on Allow |
| `script`, access `page` | A module that runs in the page itself | The whole page: its DOM, its functions, the shell's API | Confirm it's you |
| `patch` | A change to stock files, kept as base and changed copies | Any text file in `~/phone` outside a short deny list | Confirm it's you |
| `service` | A background program with its own routes | Everything the phone user can do; adds agent tools, voice commands, automation steps | Confirm it's you |

Pick the weakest part that does the job. A weaker part is safer and it also survives updates better: a css rule on a
`data-part` hook almost never breaks, a patch to forty lines of `app.js` will meet a conflict some day.

### Storage and manifest

`~/.local/share/phone/mods/<id>/`:

```
manifest.json
mod.css                 css part
mod.js                  script part
patch.diff              patch part, for reading and sharing
base/<path>             the stock file each patched file was made against
changed/<path>          the file as the mod wants it
service/                the service part's program
assets/                 pictures, fonts, sounds (5 MB per mod), served at /mods/<id>/assets/...
store.json              what the mod's script saved (64 KB)
```

Manifest version 2 (a v1 manifest is read as one css part):

```json
{
  "format": 2, "id": "battery-time", "name": "Battery time left",
  "description": "Shows the hours left beside the battery percent",
  "parts": [
    { "kind": "css", "targets": ["home", "status"] },
    { "kind": "script", "access": "sandbox", "targets": ["home"], "apiVersion": 1,
      "permissions": ["read:battery"] }
  ],
  "options": [{ "id": "colour", "type": "colour", "name": "Colour", "default": "var(--accent)" }],
  "enabled": true,
  "approved": { "hash": "sha256:...", "at": "...", "method": "tap" },
  "created": "...", "updated": "...", "osVersion": "shell 3629364 2026-11-20",
  "createdBy": { "turn": "...", "agent": "claude", "prompt": "show me how long the battery will last" },
  "suspended": { "at": "...", "reason": "...", "by": "update" },
  "history": [{ "at": "...", "what": "rebased", "from": "3629364", "to": "5a0c1d2" }]
}
```

Limits: 200 mods, 256 KB of CSS and 128 KB of script per mod, 16 patched files per mod with 512 KB per file, 5 MB of
assets per mod, 64 MB for the whole folder. The CSS checks from v1 stay, with one more allowed `url()` target: the
mod's own `/mods/<id>/assets/`.

The folder is in `/home` and outside the turn snapshots, as today. It survives an OS update, an undone update and a
boot rollback. It does not survive a wipe of `/home`: export is the backup (see Sharing).

### The hook registry

`shell/mods-hooks.json` is the one list of what mods may hook: the `data-part` names per page with a plain name, the
slots, script events, reads, actions, permissions, the current `apiVersion`, and hooks that were removed with the
version they left in. `GET /api/mods/hooks` and `phone-mod hooks` print it, so an agent does not need to read docs to
find a hook. A test checks that every registered part exists in the page sources, so stock work cannot drop a hook by
accident. Removing or renaming a hook is an OS change that needs an entry in the removed list with a plain note
("the page dots moved into the dock"); the update check reads that list.

### CSS mods (today, plus two new places)

Unchanged for the home, overlay and lock pages. New in v2:

**Options.** A mod may list options. The Mods app draws them on the mod's page, and each value reaches the CSS as a
variable, `var(--mod-<id>-<option>)`. One shared "Status clock colour" mod then serves any colour.

Built: a save takes the list as `options` (the shape in the manifest example above); the manifest keeps it as
`optionDefs` and the owner's values as `options`, an object holding only the values that differ from the defaults.
Five types: `colour` (a hex, `rgb()`/`hsl()`, a colour name or `var(--theme-variable)`), `number` (`min`, `max`,
`step`, `unit`), `switch`, `choice` (2 to 12 short lowercase words) and `text` (60 characters at most); 12 options per
mod. The values go into a `:root` block at the top of the mod's part of each sheet (the page sheets, the app sheet and,
resolved, the native status bar), so the variables reach every target. A value is never code, so changing one needs no
new OK. `POST /api/mods/<id>/options` sets them, the sheets are rebuilt, and the `mods` event carries the change to
every page and app; a script mod's runtime asks the bridge again and fires `options` when the values changed. An export
keeps the list with its defaults and never the owner's values, so an imported mod starts from the defaults. Details
and the route in docs/MODS.md "Options".

**Mods for apps.** Targets `app:<id>` (one app) and `apps` (every app built on `theme/app-kit.js`). app-kit loads
`/mods/app/<id>.css` last in `<head>`, swaps it live on the `mods` event and runs its own ready check (body, header
and tab bar still shown). The stable parts come from app-kit's own pieces: `app-header`, `app-title`, `tab-bar`,
`tab`, `sheet`, `list-row`, `button`, `toast`. An app can list more in its manifest (`"parts": {"note-card": "A note
in the list"}`), and they join the registry. Limits: apps that do not load app-kit get nothing (native GTK apps,
Android apps, Steam, pages in the Browser). An app the owner's agent built is the owner's already; edit it directly.

**The native status bar.** Target `status` is the GTK bar over apps (`StatusBar` in `shell/phone-shell.py`). It is
not a web page, so the server translates. It takes the rules a mod writes on `status-bar`, `status-clock`,
`status-icons`, `battery` and `battery-percent`, keeps the properties GTK understands (color, background-color,
opacity, font-family, font-size, font-weight, font-style, letter-spacing, padding, margin, border, border-radius,
min-height within bounds), resolves theme variables and `calc()` to values, and writes one GTK sheet that phone-shell
loads at user priority and reloads when it changes. What does not translate is left out, and the Mods app says "Part
of this mod does not show on the status bar over apps". When a mod for `home` selects status parts and the agent gave
no targets, `status` is added by itself: an orange clock should be orange everywhere. A parsing error or a bar taller
than its reserved zone is reported and the mod is switched off. Anything deeper in the native bar is a slot (a status
item) or a patch to `phone-shell.py`.

### Script mods

A script part is one ES module, `mod.js`, loaded after the page's own code on the pages in its targets. It gets a
`mod` object. Two access levels.

**Access `sandbox` (the default).** The module runs in a closed frame (`sandbox="allow-scripts"`, no shared origin
with the shell, a content policy with no network). It cannot touch the page, read the token cookie or call the API.
Everything goes through messages that `shell/ui/mods.js` answers:

| API | Does |
|---|---|
| `mod.part(name)` | A handle on the hooked elements: `text(s)`, `style({...})`, `class(add, remove)`, `attr("data-mod-x", v)`, `add(where, piece)`, `remove()`, `rect()`, `count()`, `onTap(fn)`, `onHold(fn)` |
| `mod.slot(name).add(fields)` | Put a new piece in a slot (below); returns a handle with `set(fields)` and `remove()` |
| `mod.on(event, fn)` | Events: `tick.minute`, `tick.second` (while shown), `page.show`, `page.hide`, `battery`, `network`, `media`, `theme`, `lock`, `unlock`, `notification` (app and count; text needs a permission), `app.open`, `app.close`, `app.screen` and `app.back` (in an app), `options`, `service` (messages from the mod's own service part) |
| `mod.get(what)` | Reads: `battery`, `time`, `network`, `media`, `weather`, `appearance`, `device`, `calendar.next`, `notifications` |
| `mod.do(action, args)` | Actions: `open-app`, `navigate`, `haptic`, `toggle` (a control such as Wi-Fi or the flashlight), `notify`, `ask` (hand a sentence to the agent), `call-service` (the mod's own service routes) |
| `mod.store` | `get`, `set`, 64 KB, kept across restarts |
| `mod.options` | The option values |
| `mod.every(seconds, fn)`, `mod.after(seconds, fn)` | Timers that stop while the page is hidden or the screen is off |

A piece is described as data, not HTML: `{tag, text, style, class, children, onTap}` with a short tag list (`div`,
`span`, `img` from the mod's assets or a `data:` picture, simple `svg`). The page builds it, so a sandboxed mod can
never inject markup or handlers of its own.

Reads and actions need a permission in the manifest (`read:battery`, `read:notifications.text`, `do:toggle`,
`do:open-app`, ...). The server checks each call against the mod's approved permissions. Limits: 120 messages a
second per mod with short bursts, no timers under one second (use CSS for animation), no network.

**Access `page`.** For what the hook API cannot reach. The module runs in the page itself, wrapped so its errors
carry the mod's id. It has the whole DOM, the page's own functions and the shell's API, the same as stock page code.
It still gets the `mod` object, and should use it where it can, because a `data-part` hook survives updates and a
query for `#sb-time .x` may not. This level is as strong as a patch to the page, so it needs the stronger OK. On the
lock page a page-access mod is refused: the lock screen takes css, sandboxed scripts and slots only.

**Slots.** Named places where a mod adds a piece of its own. The stock code owns the layout, so the piece follows
theme, size and edit mode:

| Slot | Piece |
|---|---|
| `control-center.tile` | A tile: icon, label, state, `onTap`, `onHold` |
| `status.left`, `status.right` | A small status item: icon or short text (also drawn on the native bar) |
| `lock.widgets` | A row under the lock clock |
| `home.widget` | A home widget of a grid size |
| `shade.section` | A section in the notification shade |
| `search.source` | Results for the search bar from a function |
| `settings.row` | A row in Settings > Mods that opens the mod's own page |
| `app.header-action` | A button in an app-kit app's header |

Slots are how mods add things, where v1 could only restyle them. Built so far: `control-center.tile`,
`lock.widgets` and `status.left`/`right` on the home page's bar; the rest answer `unavailable` (docs/MODS.md "Slots").

**In apps (built in #284).** A script part may target `app:<id>` or `apps`, the same as css. app-kit loads the shell's
runtime (`/mods.js` with the page `app:<id>`), which fetches `/mods/app/<id>.js` and runs each mod in its own sandboxed
frame, exactly as on the shell pages, with the kit's parts as hooks. On top of the page events an app sends
`app.screen` (`{app, screen, how}`: a tab, a pushed screen or a pop) and `app.back` (`{app, handled}`), and `app.open`
and `app.close` follow the app being shown and hidden. The bridge only answers a mod for a page it targets, and a fault
reported from an app counts only against a mod that runs there. On an app's own origin (appport) the page is forced to
that app's id. The status bar over apps stays css only: it is GTK, not a page.

**Faults.** A thrown error or an unhandled rejection goes to `POST /api/mods/health` with the mod's id. Three in the
watch window after a change, or ten in an hour, switch off that one mod ("it kept failing with: battery is
undefined"). Switching a script mod off removes everything it added, live, with no reload.

### Patch mods

For changes neither CSS nor the hook API can reach: a different gesture, a changed layout, a new server route, a
different rule in the idle daemon. A patch part keeps, for each file, the stock file it was made against (`base/`)
and the file as the mod wants it (`changed/`). `patch.diff` is written from those two for people and agents to read.

**Stock is never edited.** A patched file is built into `mods/.built/<path>` and laid over stock at the point of use:

| Level | Files | How the built file is used | Step |
|---|---|---|---|
| A | `shell/ui/**`, `apps/**`, `theme/**` | The server's file handler (7777 and the app port) serves the built file | #272 |
| B | `shell/**/*.mjs`, `shell/*.json` | phone-server starts with a small loader whose load hook returns the built source; the module's URL stays the stock path, so imports do not change | #274 |
| C | `shell/*.py`, `hypr/hyprland.lua`, `bin/*`, user units in `systemd/` | The stock launcher `bin/phone-launch` runs the built file under its stock path when there is one; only for the programs it starts (`LAUNCHED` in `shell/modpatch.mjs`: phone-shell, the daemons and hyprland.lua, which is checked with `Hyprland --verify-config` and applied with `hyprctl reload`; docs/MODS.md) | #275, #287 |

Never patchable (the deny list, kept in code): the mods system itself (`mods.mjs`, `modpatch.mjs`, the loader, the
launcher, `shell/ui/mods.js`), the passcode, fingerprint and confirm pages and their server halves, `lockpin`,
`lockstate`, `authconfirm`, `confirmsheet`, `snap.mjs`, `updates.mjs`, `shell-update.mjs`, `bin/phone-shell-update`,
`agentsroot.mjs`, and anything outside `~/phone`. Root's tools (`phone-sudo`, `phone-snap`, system units) are out of
reach by design. Binary files are not patched; a mod replaces a picture or sound through its assets and a css or
script part.

**Building.** For each path: start from the stock file, then merge each enabled mod onto it, oldest first, with a
three-way merge (`git merge-file`: current, the mod's base, the mod's changed file). When stock equals the mod's base
this gives back the changed file exactly. Two mods may patch one file when their changes do not touch the same lines;
the second one that does is refused when it is made ("it changes the same lines as your mod Compact shade"). A mod is
all or nothing over its files. Each built file is syntax checked for its type (`node --check`, `python -m py_compile`,
CSS, HTML, JSON, lua) before it is used.

**Start guard.** A patch to the server or the native shell can stop that program from starting, and then no safe mode
inside it runs. So the loader and the launcher, both stock and both on the deny list, keep a start count outside the
patched code. A program that started with patches and did not reach its healthy mark within 30 seconds, twice in a
row, starts from stock the third time. Its patch mods are suspended ("the phone's server did not start with it") and
the owner gets the notification once the server is up. The boot rollback of docs/SYSTEM.md is still underneath.

**Making one.** An agent does not write diffs by hand. It edits the files in `~/phone` as it would for a stock
change, checks the result on the screen, then runs `phone-mod make patch --name "..."`. That captures the change
into a mod and puts the stock files back, so `git status` is clean again.

### Service mods

A service part is a program in the mod's folder, run by the server as the user unit `phone-mod-<id>`. Use it for
anything that should happen with no page open: sync something every hour, watch a folder, hold a connection, answer a
voice command. It can:

- call the phone's API (calls are tagged with the mod's id and logged);
- serve its own routes under `/api/mod/<id>/...`, which its script part and other callers reach through the server;
- send events to its script part, post notifications;
- declare, in the manifest: agent tools (they appear in `phone-tools` for every agent), voice commands
  (`shell/assistant-intents.mjs`), automation triggers and actions (`shell/automations.mjs`), a schedule, packages it
  needs (installed through the normal guarded pacman path, named on the OK sheet).

Plainly: a service mod runs as the phone user and can do what an agent turn can do. It is not sandboxed, and the OK sheet
says so. What bounds it is the owner's OK, the resource limits (150 MB of memory and 20% of a core unless the manifest
asks for more, shown on the sheet), the freeze with the screen off unless it has the `background` permission, and safe
mode: five restarts in ten minutes or a memory kill switch it off. `sudo` still goes through `phone-sudo`.

## Safe mode in v2

v1 switches the changed mods off and turns the stock look on for everything. With many mods that is too blunt. v2:

- A fault that names its mod (a script error, a service crash loop, a GTK parsing error, a failed start with one
  patch mod on that program) switches off that mod only. The others stay on.
- A fault that cannot be pinned (a page that lost a part, a web process that keeps restarting) switches off the mods
  changed inside the watch window, as today. When none changed, it goes by stage: patch mods for that page first, then
  page-access scripts and services, then sandboxed scripts, then css, with a fresh check after each stage, and stops at
  the first stage that makes the page healthy. The stock look stays on only while this runs, a few seconds.
- Every suspended mod keeps its reason, and the Mods app offers Try again (switch on with a watch on that mod alone)
  and "Ask the agent to fix it".
- The Stock look switch, the `STOCK` file and `PHONE_MODS=off` cover every part kind: no sheet, no script frame, no
  built file served or loaded, no service running, the native bar's sheet empty. Patches to the server and native
  programs take a restart of that program to leave, which the switch does after asking.
- A new hardware way in for a phone whose screen is unusable: holding volume down while the lock screen starts writes
  the `STOCK` file. (The ssh route in docs/TROUBLESHOOTING.md stays.)

## How a patch mod is rebased over an OS update

"Rebase" here means: stock changed under the mod, so build the mod's change onto the new stock. It is the same build
as above, and it runs whenever a stock file under a patch mod is no longer the mod's base: after a shell update, after
an undone update, after `phone-push` from a development Mac, after an agent's stock change, and as a last line of
defence when a file is served (the server compares the stock file's size and mtime with what the build saw).

For each file of each patch mod:

1. Stock is the same as the base: nothing to do.
2. Stock is the same as one of the mod's last three bases (an undone update): use the changed file kept for it.
3. Otherwise merge: new stock, the mod's base, the mod's changed file.
   - No conflict and the syntax check passes: the mod is rebased. Its base becomes the new stock, its changed file
     the merge result, and the history gets a line. The owner's OK stays, because the change they approved is the
     same change. The Mods app shows "Fitted to the OS update of 21 Nov".
   - The result equals the new stock: the OS took the same change. The mod is switched off as absorbed, with a note
     and no warning: "The OS now includes this change".
4. Then the update watch (below) checks the page or program still works with it.

A mod is suspended, never deleted and never half applied, in these cases. The reason is what the owner reads:

| Case | Reason shown |
|---|---|
| The merge has a conflict | "The OS update changed the same lines of the notification shade's code (overlay.js) that this mod changes." |
| The stock file is gone or was renamed | "The OS no longer has the file this mod changes (homeedit.js)." |
| The merged file fails its syntax check | "This mod no longer fits the new version of the home screen's code." |
| The file moved onto the deny list | "The OS now protects the file this mod changes." |
| The page or program broke in the update watch | "The home screen stopped working with this mod after the update." |
| The program did not start (start guard) | "The phone's server did not start with this mod." |
| A script uses a hook the registry lists as removed | "It uses the page dots, which the update moved into the dock." |
| A script asks for an `apiVersion` the OS no longer has | "It was made for an older version of mods." |
| A service keeps crashing | "Its background part kept stopping (5 times in 10 minutes)." |

File names are given with a plain name first, from a small table of the OS's main files, and the path in brackets.

Repair is an agent's job, one tap away. "Ask the agent to fix it" opens the ask sheet with "Fix my mod Compact shade
for the new OS version". The agent runs `phone-mod rebase <id>`, which prints the base, the mod's change and the new
stock for each conflicted file, writes the new changed file and saves. The content changed, so the owner gives the OK
again, on a sheet that shows the new diff.

CSS and sandboxed script mods have nothing to rebase. They depend on hooks, and the registry test keeps hooks alive
across OS versions. A css mod whose hook was removed selects nothing and breaks nothing; it is marked "may not show
any more" and left on.

## What happens at update time

Two kinds of update exist. Package updates (`shell/updates.mjs`, pacman, a snapper pair) change the engine under the
mods: WebKit, GTK, node, python, Hyprland. Shell updates (`shell/shell-update.mjs`, a signed fast-forward of
`~/phone`) change the stock files that mods hook and patch. Both end in the same check, `mods.afterUpdate()`:

1. **Before the install.** Nothing is switched off ahead of time. For a shell update, the check page runs a trial
   rebase against the fetched commit and says what to expect: "Your 9 mods will carry over", or "Compact shade will
   need fixing after this update". The owner can still install.
2. **The install runs** as today. Mods are not involved.
3. **Static check.** Every enabled mod is validated again against the new rules and the new hook registry; scripts
   are checked for their `apiVersion` and removed hooks.
4. **Rebase.** Every patch part is rebuilt on the new stock. Mods that do not fit are suspended with their reason
   before any patched file is served or loaded, so the first start after an update never runs a stale patch.
5. **Update watch.** Safe mode is armed for all enabled mods at once, for ten minutes of screen-on time or until each
   page and program has reported healthy once. A failure is handled by stage as described under Safe mode. The start
   guard covers the server and native programs.
6. **Across a restart.** When the update needs a restart of phone-server or the phone, `mods/pending-check.json` is
   written first and the check runs at the next start, before the patched files are used.
7. **The result.** `afterUpdate` returns `{checked, kept, rebased, absorbed, suspended: [{id, name, reason}]}`. It is
   stored in the update's result, shown as one line in Settings > Software update ("All 9 mods still work" or "1 mod
   was turned off: Compact shade. Open Mods"), and one notification is posted when anything was switched off.

"Undo this update" runs the same check with the old stock. The mods folder is outside the snapshots, so the mods are
all still there, and step 2 of the rebase finds the bases they had before.

`updates.mjs` calls it from `finish()` (also after a partial install) and after `undo()`. `shell-update.mjs` calls it
after install and undo. The end of an agent turn calls it when the turn changed a file under a patch mod.

## Permissions and the owner's OK

A mod with only css parts needs no OK, as today: the checks make CSS harmless and safe mode covers the rest.

Any mod that runs code needs the owner's OK before it is first switched on, and again when its code changes. The
approval is tied to a hash of the mod's code, targets, access and permissions. A new name or description does not
need a new OK. A clean rebase does not need one either.

| Level | For | The sheet |
|---|---|---|
| 1 | Sandboxed scripts | Allow / Don't allow |
| 2 | Page-access scripts, patch parts, service parts | Confirm it's you (fingerprint or passcode, `shell/authconfirm.mjs`). With no passcode set: the same sheet with Allow / Don't allow |

The sheet says, in this order: the mod's name; who made it and from which request ("Made by Claude when you asked:
make the shade more compact"), or "From a file" for an import; what it reaches in plain words ("Changes the code of
the notification shade", "Runs in the background and can do what an agent can", "Reads battery level"); the options
View code or View changes; the two buttons. For level 2 one line is always there: "This mod is as powerful as an
agent. Allow it only if you asked for it or trust where it came from."

Rules:

- The sheet is drawn on the protected surface the confirm sheet uses. While it is up, injected input from the phone
  use tools is refused (`auth.active()`), so an agent cannot tap Allow on its own mod. The approve route answers only
  to that sheet.
- An agent that makes such a mod gets `needsOk` back at once and tells the owner: "I made a mod called Compact shade.
  It changes the OS's code, so it needs your OK on the screen." `phone-mod wait` blocks until the answer.
- On a locked phone the sheet waits. A notification says a mod is waiting.
- Three asks per mod per hour. After Don't allow, the mod stays saved and off, and the agent must not ask again in the
  same turn.
- No "always allow" setting in v2. If the asks become a burden we add one for level 1 only.
- Permissions are checked on every call by the server (sandboxed scripts) or shown as information (page scripts,
  patches and services, which cannot be held to a list and are not pretended to be).
- Voice never gives the OK.

## phone-mod: the CLI for agents in Terminal

Agents in the Agents app have the `mod_list`, `mod_save` and `mod_toggle` tools. An agent started from Terminal
(Claude Code, Codex, OpenCode in a shell) has no phone tools unless it set up MCP, and curl with a JSON body is a poor
way to send code. `bin/phone-mod` is a thin command over the same routes, with the token header read for it.

```
phone-mod list [--json]                         every mod: id, kind, state, name
phone-mod show <id> [--code]                    manifest, parts, reason if suspended
phone-mod hooks [page|app:<id>] [--json]        parts, slots, events, reads, actions, permissions

phone-mod make css     --name N [--target home,status] [--desc D] FILE|-
phone-mod make script  --name N [--target home] [--access sandbox|page] [--permission P]... FILE
phone-mod make patch   --name N [PATH...]       capture the working tree's changes, put stock back
phone-mod make patch   --name N --from-diff FILE
phone-mod make service --name N DIR
phone-mod add <id> css|script|patch|service ... add a part to a mod
phone-mod edit <id> [--name N] [--desc D] [FILE] update; code changes need the OK again

phone-mod enable <id> | disable <id> | delete <id> --yes
phone-mod stock on|off
phone-mod wait <id> [--timeout S]               until the owner's OK and a clean watch
phone-mod check [<id>] [--against COMMIT]       static checks and a trial rebase
phone-mod rebase <id>                           show and repair a suspended patch mod
phone-mod export [<id>...] [-o FILE] [--with-request]
phone-mod import FILE [--enable]
phone-mod adopt [--apply]                       local commits in ~/phone into patch mods (below)
phone-mod status                                stock look, waiting for OK, suspended, last update check
```

`--asked "the owner's words"` records the request when the agent is not inside a server turn; inside one, the turn
supplies it. Exit codes: 0 done, 2 refused by a check (the reason on stderr), 3 waiting for the owner's OK, 4 the owner
said no, 5 switched off by safe mode, 6 no such mod. `delete` is only for when the owner asks to remove a mod.

The loop for an agent is short: `phone-mod hooks home`, write the file, `phone-mod make ...`, look at the screen,
`phone-mod wait` when an OK is needed, then tell the owner the mod's name and where to switch it off.

### Local changes that block shell updates

A phone that already has local commits in `~/phone` (every stock change an agent made there) cannot take shell
updates. `phone-mod adopt` lists those commits and uncommitted edits against the publisher's branch and turns each
into a patch mod named from its commit message. With `--apply`, after the owner's OK, it resets `~/phone` to the
publisher's commit. Settings > Software update > Shell offers it when the state is `diverged`. From then on the phone
updates again and the owner's changes ride along as mods. Built in #286; docs/MODS.md "Adopting local changes" has
the details.

## How an agent chooses: a mod or a stock change

Ask one question first: is this for this owner, or for everyone who runs the OS? For this owner, it is a mod, unless
no mod can do it. Then go down this list and stop at the first row that fits.

| The request | Do |
|---|---|
| Something Settings already has (theme, accent, wallpaper, icon style, text size, lock clock style) | The setting, `POST /api/appearance` |
| The look of a hooked part, on a shell page, in an app or on the status bar over apps | A css mod |
| Show something, react to something, a tap that does something, on a hooked part | A sandboxed script mod |
| A new tile, status item, lock or home widget, shade section, search source | A script mod using a slot |
| Something on a page that hooks and slots do not reach | A page-access script mod; mention the missing hook in your answer |
| A change to how the OS's own code works: a gesture, a layout, a rule in the server or a daemon | A patch mod |
| Something that runs with no page open, a new voice command, a new agent tool, a schedule | A service mod |
| A whole new app or game | The owner's own app (docs/APPS.md), not a mod |
| A bug in the OS, or the owner says "this belongs in the OS" or "for everyone" | A stock change, one turn, committed |
| Packages, `/etc`, system units, kernel, firmware | A system change as today (docs/SYSTEM.md); mods do not reach these |

Further rules:

- Never edit stock files for a personal change. A stock change on the phone stops shell updates until it is adopted.
- A bug fix is a stock change even when a patch mod could carry it, because everyone needs it. If the owner's phone
  needs the fix today and the OS will get it later, make the patch mod and say so. It will be absorbed when the OS
  catches up.
- When a patch grows past about 150 changed lines or 8 files, stop and think again: it is probably a feature that
  wants a slot, a service part or an app.
- Prefer hooks to selectors, slots to injected elements, and a sandboxed script to a page script.
- Always tell the owner in plain words: the mod's name, what it does, and that the Mods app switches it off. For a
  mod that needs the OK, say that it is waiting on their screen.
- Check the screen after making it, as for any UI change.

## The Mods app in v2

The list says what kind each mod is in plain words: "Look", "Adds behaviour", "Changes the OS's code", "Runs in the
background". States: On, Off, Waiting for your OK, Turned off (with the reason in red), Now part of the OS. A mod's
page adds: its parts, its permissions in plain words, options, the code or the changes per file, its update history,
Try again, and "Ask the agent to fix it". After an update the top of the list carries the result line. Built in #281: docs/MODS.md
"The Mods app" has the details and the table of states with their harness screens.

### Voice

"Turn off my mods" (stock look on), "turn my mods back on", "turn on the orange clock mod", "what mods do I have",
"why was my mod turned off". On the lock screen, only turning off works.

Built: docs/ASSISTANT.md has the phrases, the name match and the refusals. A mod that waits for the owner's
OK is never switched on by voice; the sheet opens on the screen and the assistant says so.

## Sharing and importing

Export format `weirdfish-mods` version 2, one JSON file (`weirdfish-mod-<id>-<date>.phonemod`, type `application/x-phone-mod`, up to 8 MB; a plain `.json` imports too): the manifest,
every part's code, assets as base64, and for patch parts the diff, the base hashes and the OS version. The owner's
request text and turn ids are left out unless the owner asks to include them, since a request can be personal. Option
values are not exported; the receiver starts from the defaults. Approvals are never exported.

Importing:

- Sources (built): a file picker that starts in Downloads, pasted text, and "Open with Mods" from Files and the
  share sheet (a file that came by Quick Share lands in Downloads). docs/MODS.md "Sharing mods" has what was built.
- A preview comes first and nothing is saved before the owner taps Import: name, kind, what it reaches, permissions,
  the code or changes, "made on OS version X, yours is Y", and the result of a trial build.
- Every imported mod comes in switched off. Switching on a mod that runs code asks for the owner's OK like a new one,
  and the sheet says "From a file".
- A patch part made on another OS version is rebased on import with the same merge. Its base is the stock text the
  file carries (built: the export holds each file's base and changed text, not a commit). With no clean result the
  import is refused with the reason and the option "Ask the agent to adapt it".
- Version 1 files import as before.
- One bad mod in a file refuses that mod only (v1 refused the whole file), and the preview says which.

There is no store and no signing in v2. A mod file is code from someone else, and the preview and the OK are the
protection. A list of mods we publish ourselves, signed with the shell update keys, is a later step.

## What v2 does not do

- Mods cannot change root's side: the guard, snapshots, system units, `/etc`, the kernel.
- Mods do not reach native GTK apps, Android apps, Steam or web pages in the Browser.
- A sandboxed script has no network. A mod that needs the network uses a service part.
- Mods cannot touch the passcode, fingerprint and confirm screens.
- A patch mod can still lose to a big OS rewrite of its file. It is then suspended with its reason and repaired by an
  agent; it is never silently dropped or half applied.

## Open questions for the owner

1. Level 2 with no passcode set is a plain Allow tap. Should a phone with no passcode be allowed patch and service
   mods at all? This design says yes, it is their phone.
2. The volume-down way into the stock look at the lock screen: wanted, or is the ssh route enough?
3. Should agents' new apps also move out of `~/phone` (an owner's apps folder), so they stop blocking shell updates?
   Step 23 handles them either way, but a proper home for them is its own task.

## Plan

Each step is one small board task. Order is by the blockers given; steps in one phase can run side by side when
their blockers are done.

**Phase 0, groundwork**

| Step | Task | What | Blocked by |
|---|---|---|---|
| 1 | #264 | Manifest v2 with parts, per-mod suspend, assets | |
| 2 | #265 | Hook registry and `GET /api/mods/hooks` | |

**Phase 1, CSS everywhere and the CLI**

| Step | Task | What | Blocked by |
|---|---|---|---|
| 3 | #266 | `bin/phone-mod` (css first) | #264, #265 |
| 4 | #267 | CSS mods for apps | #264, #265 |
| 5 | #268 | Native status bar mods | #264, #265 |

**Phase 2, mods that run code**

| Step | Task | What | Blocked by |
|---|---|---|---|
| 6 | #269 | The owner's OK | #264 |
| 7 | #271 | Script mods, server side | #264, #269 |
| 8 | #273 | Script runtime on the shell pages (sandbox) | #271 |
| 16 | #279 | Page-access scripts and slots | #273 |

**Phase 3, patch mods**

| Step | Task | What | Blocked by |
|---|---|---|---|
| 9 | #270 | Patch engine (build, rebase, reasons) | #264 |
| 10 | #272 | Serve patched page files | #270 |
| 11 | #274 | Patches for the server (loader, start guard) | #272 |
| 12 | #275 | Patches for the native shell, daemons, compositor config | #272 |
| 13 | #277 | Patch mods through the API, tools and `phone-mod make patch` | #266, #272 |

**Phase 4, updates**

| Step | Task | What | Blocked by |
|---|---|---|---|
| 14 | #276 | The mods check after an update | #272 |
| 15 | #278 | Wire it into updates.mjs, shell-update.mjs, turn end; Software update line | #276 |
| 18 | #281 | Mods app v2 | #276, #277 |

**Phase 5, reach and sharing**

| Step | Task | What | Blocked by |
|---|---|---|---|
| 17 | #280 | Service mods | #266, #269 |
| 19 | #282 | Sharing and importing, format 2 | #271, #277 |
| 20 | #283 | Agent guidance in AGENTS.md, MODS.md, TOOLS.md | #266, #277 |
| 21 | #284 | Script mods in apps, and options | #267, #273 |
| 22 | #285 | Voice route | #269 |
| 23 | #286 | `phone-mod adopt` for local changes | #274, #277 |

The first thing the owner can feel is the end of phase 1: mods in apps, on the status bar over apps, and made from
Terminal. The headline promise, a code change that survives an OS update, is done at the end of phase 4.
