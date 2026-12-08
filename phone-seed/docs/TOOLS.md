# Agent tools (phone-tools MCP server)

Agents on this phone get one set of typed tools for reading and controlling it, the way App Intents or
Gemini function calling work on a stock phone: each tool has a name, a JSON Schema for its input, a
structured JSON result, and hints that say whether it changes anything. The tools are served by
`shell/mcp/phone-tools.mjs`, a Model Context Protocol server over stdio. It calls the shell's HTTP API
(docs/API.md) and nothing else, so a tool can never do more than the API allows, and the lock screen
rules apply to it too.

- Run: `node /home/<user>/phone/shell/mcp/phone-tools.mjs` (env `PHONE_API` optional, default `http://127.0.0.1:7777`).
- Protocol: JSON-RPC 2.0, one message per line. `initialize` (protocol `2025-06-18`; `2025-03-26` and
  `2024-11-05` are accepted, and an unknown version gets `2025-06-18`), `notifications/initialized`,
  `tools/list`, `tools/call`, `ping`. Batches (arrays) are answered with an array. Node built-ins only.
- Logs: one line per call on stderr (`phone-tools: <tool> ok|error <ms> ms`); stdout carries only protocol messages.
- Device state route underneath: `GET /api/device` and `GET /api/device/weather` (`shell/device.mjs`, docs/API.md "Device state").

## Who has it

| Agent | Registration | Check |
|---|---|---|
| OpenCode (chat turns in `~/phone`) | `~/phone/opencode.json`, `mcp.phone` (`type: local`, `command: [node, <path>]`) | `cd ~/phone && opencode mcp list` shows `phone connected` |
| Claude Code | `~/phone/.mcp.json` (`mcpServers.phone`, stdio). Chat turns run `claude -p`, which loads project servers without the approval prompt; `~/phone/.claude/settings.json` (`enabledMcpjsonServers: ["phone"]`) approves it for interactive use once the folder is trusted | `claude mcp list` says "Pending approval": that is the interactive state; a `-p` run lists `phone` in the `mcp_servers` of its `system/init` event |
| Voice agent (`~/.local/share/phone/assistant/agent`) | registered there by the assistant's own config (docs/ASSISTANT.md) | |

The resident `opencode serve` (`phone-ocserve.service`, docs/SHELL.md) reads a directory's config when it first
loads that directory. For the voice agent, phone-server reloads that directory when the MCP server file
changes and once after each phone-server start (agents.mjs preload); for `~/phone`, restart the unit
(`systemctl --user restart phone-ocserve`) after changing the tool list.
In Claude Code and OpenCode the tools show as `phone_<tool>` or `mcp__phone__<tool>`.

## Results and errors

Every result is a JSON object, sent both as `structuredContent` and as one text block holding the same JSON
(for clients that read only text). `ok: true` on success. On failure `ok: false` with an `error` written for
a model to act on, and the MCP result has `isError: true`; nothing throws.

- Bad arguments: `{ok:false, error:"invalid arguments: arguments.value must be at most 100"}` (checked
  against the tool's schema before anything runs; unknown keys are refused).
- Locked phone (the API answered 423): `{ok:false, locked:true, error:"The phone is locked, so nothing was done..."}`.
  Only routes that would put something on screen are refused while locked (docs/API.md "Lock screen"):
  `open_app` is; volume, brightness, toggles, timers, alarms and screenshots still work.
- Server down or restarting: `{ok:false, error:"the phone shell server is not reachable at ..."}`.
- Unknown tool name: a JSON-RPC error `-32602` (a protocol error, not a tool result).

## Tiers

| Tier | Meaning | Annotations |
|---|---|---|
| read | No side effects | `readOnlyHint: true` |
| act | Changes a setting or starts something at once; easy to reverse; no confirmation | `readOnlyHint: false, destructiveHint: false` |
| modify | Changes files on the phone through an agent turn; snapshotted and undoable | `destructiveHint: true` |

The tier is also in each tool's `_meta["phone/tier"]`.

## Catalog

| Tool | Tier | Input | Output (besides `ok`) |
|---|---|---|---|
| `device_status` | read | `sections?: [os, cpu, battery, memory, storage, network, display, audio, apps, modes]` | the `GET /api/device` answer: one object per section, `errors` for any that failed |
| `list_apps` | read | `query?: string` | `apps: [{id, name, kind: builtin\|web\|webapp\|native, source?, description?, score?}]`, `total` |
| `running_apps` | read | none | `foreground` (null on the home screen), `onHomeScreen`, `windows`, `background`, `memory {availableMB, totalMB}` |
| `notifications` | read | `limit?: 1..50` (10) | `items: [{id, app, title, body, time, read}]` newest first, `count`, `unread`, `dnd` |
| `alarms_and_timers` | read | none | `alarms: [{id, time, days, repeats, label, on, nextRing}]`, `timers: [{id, label, state: running\|paused\|ringing, remainingSec, durationSec, endsAt}]`, `ringing` |
| `weather` | read | `place?: string`, `day?: today\|tonight\|tomorrow\|weekend\|<weekday>\|YYYY-MM-DD\|0..15` | `place`, `units`, `days`, `current` (today), `tonight` |
| `get_location` | read | `fresh?: boolean`, `waitSeconds?: 5..60` | `latitude, longitude, accuracyM, source: gps\|wifi\|last\|ip, ageS, approx, locationOff, town, region, timezone, searchingGps, gotFreshFix?` (`GET /api/location/here`; `fresh` first waits for a GPS fix with `POST /api/location/fix`) |
| `lookup_place` | read | `query?: string` or `latitude` and `longitude` | `place:{name, region, country, latitude, longitude}`, and when the position is known `distanceKm`, `bearing`, `from` (`GET /api/location/lookup`; towns of 1000 people or more, not streets or shops) |
| `now` | read | none | `iso, date, time, time12, weekday, timezone, utcOffset, epochMs` (local, no API call) |
| `set_toggle` | act | `name: wifi\|bluetooth\|dnd\|flashlight\|mute\|battery_saver\|night_light\|location\|auto_rotate\|auto_brightness`, `on: boolean` | `name, on` |
| `set_level` | act | `name: volume\|brightness`, `value: 0..100` | `name, value` (brightness 0 becomes 1); the on-screen level indicator shows |
| `open_app` | act | `name` or `id` | `app {id, name, kind}`; when several match equally, `ok:false` with `candidates` |
| `timer_set` | act | `seconds: 1..86400`, `label?` | `timer {id, label, state, remainingSec, durationSec, endsAt}` |
| `timer_cancel` | act | `id?` | `cancelled`; without id and several timers, `ok:false` with `timers` |
| `alarm_set` | act | `time: "HH:MM"` (24 h), `label?`, `days?: [sunday..saturday, daily, weekdays, weekends]` | `alarm {id, time, days, repeats, label, on, nextRing}` |
| `notes` | act | `action: list\|search\|read\|create\|append`, `query?`, `id?`, `title?`, `text?`, `folder?`, `limit?` | `notes: [{id, title, folder, pinned, edited, preview, tags}]` (list, search), `note {id, folder, pinned, words, text}` (read), `id` (create, append); the Notes app, `/api/notes/*`; never deletes |
| `media` | act | `action: play\|pause\|toggle\|next\|previous` | `player {app, title, artist, playing}`, `changed` |
| `screenshot` | act | none | `folder` (`~/Pictures/Screenshots`; the shell shows the thumbnail) |
| `app_check` | read | `id` (the app's folder) | `passed`, `errors`, `findings`, `screenshot` (`/tmp/app-check-<id>.png`), `text`, `next`, plus the picture as an image block: `bin/app-check --render` through `POST /api/apps/check`; works while locked, the one look a new app needs (docs/APPS.md) |
| `screen_read` | read | none | `snap`, `source: home\|browser\|native\|android`, `app`, `title`, `url?`, `count`, `text` (one line per element: `e4_7 button "Search" (540,212) [flags]`); docs/AGENT-USE.md |
| `screen_look` | read | none | as `screen_read`, plus `picture {width, height, factor}` and a half-panel JPEG (540x1206, factor 2) as an MCP image block |
| `tap` | act | `id` or `text` or `x, y` (panel px), `long?`, `confirmed?` | `did`, `changed`, `screen {snap, text}`; risky targets answer `code: needs_owner` |
| `type_text` | act | `value`, `id?` or `field?`, `submit?` | as `tap`; password fields refused |
| `scroll` | act | `dir: down\|up\|left\|right`, `amount?: 0.1..0.8`, `id?` | as `tap` |
| `swipe` | act | `x1, y1, x2, y2` (panel px), `ms?` | as `tap` |
| `navigate` | act | `to: back\|home\|recents` | as `tap` |
| `mod_list` | read | `id?` | `stock, suspended, mods [{id, name, description, kinds, targets, enabled, needsOk, suspended, createdBy, ...}]`; with `id`: `mod` with its `css` and `script` (docs/MODS.md). Look here first and change an existing mod rather than stack a second |
| `mod_save` | act | `css` and/or `script` with `name` (new), `id?` (update), `description?, targets? [home\|overlay\|lock\|all\|status\|apps\|app:<id>], access? [sandbox\|page], permissions?, enabled?` | `mod` (no code), `stock`; a change for this owner as a mod, applied live, shown in the Mods app (docs/MODS.md "When to make a mod"). A script saves it off with `needsOk`: `mod_toggle` asks the owner on the phone. With `files` ([{path, changed}]) or `diff` instead of css and script: a patch mod (`POST /api/mods/patch`), saved off until the owner's OK. Service mods and sharing are `phone-mod` only (`make service`, `export`, `import --preview`) |
| `mod_toggle` | act | `id, enabled` or `id, delete:true` or `stock` | `mod` or `deleted` or `stock`; a mod that runs code without the OK answers `code: "needs-ok", waitingForOwner` (the OK sheet is on the phone: tell the owner). Delete only when the owner asks |
| `phone_task` | modify | `request: string` | `taskId, status` (from `POST /api/assistant/task`; `ok:false, error:"task route not available"` until that route exists) |
| `task_status` | modify (read-only hints) | `taskId`, `wait?` (0 to 25 s long poll) | `taskId, state: running\|done\|error, steps, reply?` (from `GET /api/assistant/task/<id>[?wait=N]`) |
| `undo_last_change` | modify | `older_ok?` | `turn {id, description, created, files, settings?, apps?}`, `reverted`, `settings {restored, kept}` (settings it changed through the API, put back), `apps {removed, restored, kept}` (apps it made, removed, or changed, put back); `conflicts` when a later turn touched the same files (nothing undone); a change over an hour old is named and not undone unless `older_ok` (only after the owner confirms) |

`set_toggle` has no airplane mode: the owner has one since 2026-11-07 (the control center tile, `POST
/api/controls/airplane`), but it switches Wi-Fi off and would cut the agent off the phone, so it is not a tool.

### Examples

```
device_status {"sections":["cpu","battery"]}
-> {"ok":true,"ms":11,"sections":["cpu","battery"],
    "cpu":{"cores":8,"tempC":49.2,"tempMaxC":55.9,"clusters":[{"name":"little","cpus":[0,1,2,3],"curMHz":2016,"tempMaxC":51.9,"tempAvgC":50.1,...},
           {"name":"big",...},{"name":"prime","cpus":[7],"curMHz":3187,"tempMaxC":55.9,...}],
           "gpu":{"curMHz":220,"tempMaxC":38.4},"skinC":37.8,"thermalGear":3},
    "battery":{"percent":80,"status":"Charging","charging":true,"tempC":34.1,"minutesToFull":88,"speed":"Slow charging",...}}

open_app {"name":"cal"}
-> {"ok":false,"error":"\"cal\" matches several apps; open one by id",
    "candidates":[{"id":"desktop:org.gnome.Calendar","name":"Calendar","kind":"native"},{"id":"desktop:org.gnome.Calculator",...}]}

weather {"place":"San Francisco California","day":"tomorrow"}
-> {"ok":true,"place":{"label":"San Francisco, California",...},"units":{"temperature":"F",...},
    "days":[{"date":"2026-10-22","weekday":"thursday","condition":"Rain","high":62,"low":54,"precipChance":50,...}]}

alarm_set {"time":"06:30","days":["weekdays"],"label":"Work"}
-> {"ok":true,"alarm":{"id":"…","time":"06:30","days":["monday",…,"friday"],"repeats":true,"on":true,"nextRing":"2026-10-22T06:30:00-07:00"}}
```

App names are matched like home screen search: exact name or id, then prefix, word prefix, initials, substring
(3 letters or more), then letters in order. Ties go to the phone's own apps (Settings, Browser, Files, Terminal
first, then `apps/<id>`) before installed desktop apps, so "Maps" opens the Google Maps web app (`apps/google-maps`), not GNOME Maps.
Web apps inside the home page open with `POST /api/navigate {view:"app"}`, site web apps and `apps/<id>`
native apps with `POST /api/open {app}`, installed apps with `POST /api/open {desktop}`.

## Measured (on the phone, 2026-10-22, MCP round trip from a client)

| Call | ms |
|---|---|
| `device_status`, all sections (server part about 50 to 100 ms) | 101 |
| `device_status` cpu, battery | 11 |
| `list_apps` | 12 |
| `running_apps` | 30 |
| `notifications` | 7 |
| `alarms_and_timers` | 11 |
| `now` | 44 (first call; Intl start-up) |
| `weather` (network) | about 2000 |

`GET /api/device` alone: about 50 ms in the server, 60 ms over curl.

## Adding a tool

1. If the phone cannot do it through the API yet, add the route first (a module with `handle(path, method,
   body, url)`, docs/SHELL.md) and document it in docs/API.md.
2. Add an entry to `TOOLS` in `shell/mcp/phone-tools.mjs`: `name` (snake_case, a verb or a noun the model
   will reach for), `title`, `tier`, `annotations` (`READ`, `ACT(idempotent)` or explicit hints),
   `description` written for a model (what it does, units, what it refuses, what to do on ambiguity),
   `inputSchema` (`type: object`, `additionalProperties: false`, every field typed with ranges, enums and
   patterns; the validator supports type, enum, properties, required, minimum, maximum, minLength,
   maxLength, pattern, items, minItems, maxItems, uniqueItems and anyOf; a top-level anyOf, oneOf or allOf is
   enforced here but left out of the published schema, because model APIs refuse the whole tool list over it, so say
   in the description what it requires), `outputSchema` (`OUT({...})`,
   `ok` required), and `run(args)` returning a plain object.
3. In `run`, call the API with `get(path, what, ms)` or `post(path, body, what, ms)`; each gives `{r, bad}`.
   Return `bad` when it is set (it already says locked, unreachable, 404 or the route's own error),
   else shape `r.data` into a small result. Keep results compact: names and numbers a model can use,
   not raw dumps.
4. Add the request mapping and an error path to `shell/test/phone-tools.test.mjs` (routes on the fake API
   at the top of `offline()`), and the name to `NAMES`. Run `node shell/test/phone-tools.test.mjs`.
5. Add a row to the catalog above. Agents see the new tool at their next start.

## Tests

- `node shell/test/phone-tools.test.mjs`: on any machine, against a fake API it starts: schema validation,
  `tools/list` shape, the handshake and version negotiation, each tool's request mapping, error paths
  (bad input, 423, 404, server down), batches, exit on end of input.
- `PHONE_TOOLS_LIVE=1 node shell/test/phone-tools.test.mjs` on the phone: spawns the server against the real
  API, calls read tools only (device_status, list_apps, running_apps, notifications, alarms_and_timers,
  now), checks the results and prints the latency.
- `node shell/test/location.test.mjs`: distance, bearing and the lookup's input checks in `shell/location.mjs` (made-up coordinates).
- `node shell/test/device.test.mjs`: `shell/device.mjs` against a fake sysfs tree (clusters, zones, gear),
  section parsing, the weather day logic and shaping.
