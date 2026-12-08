# Phone use: agents that operate the phone like a person

Any agent on the phone (the voice assistant, Claude Code, OpenCode and the others in the Agents app) can read the
screen and act on it with a finger: open an app, tap, type, scroll, go back or home, in the phone's own apps, the
browser and web apps, GTK apps and Android apps. The owner sees it happen: a pointer glides to each target, every tap
leaves a ring, swipes leave a fading stroke, the screen edge glows while the agent drives, and a pill at the bottom says
what it is doing with a **Stop** button (2026-11-04).
Since 2026-11-17 the overlay is drawn like Claude's or Codex's computer use, calm and professional (owner, the same
day: "i dont want the computer use UI to be too rainbow-y or neon, make it look really professional kinda like claude
computer use or codex computer use"; a multicolour Siri-style version from that morning was replaced):
- One colour: the theme's accent calmed to a soft, unsaturated tone (`palette()`: saturation 0.3 to 0.48;
  a grey accent gives a warm clay tone like Claude's), with a pale and a deeper tint of the same hue. No other hues.
- The edge: a thin line in that colour with a soft glow about 20 px deep, along the screen's real outline (the stock
  squircle corners in `shell/ui/panel.json`). It breathes a little while the agent thinks ("Thinking", "Checking the
  screen", "Starting", "Working"), holds still while it acts, brightens for a moment on each touch, and dims while
  paused.
- The pointer: a neutral arrow (white, dark hairline, soft shadow), no label (owner, 2026-11-08). It glides on a slight
  curve with easing, leans into the motion and stirs slightly in place while the agent thinks (Codex's cursor does
  this). At display scale 2 it is drawn 1.2 times larger (`pill_zoom`).
- Before a tap: four thin white corner marks close in on the target while the pointer travels there, then fade as it
  lands. The tap: one ring in the run's colour over a faint disc. A long press fills a ring over its hold. Swipes and
  scrolls leave a short thin tail.
- Typing: the words appear in a small dark bubble by the pointer, a few letters at a time, with a caret.
- The pill: dark glass with a hairline rim and a neutral shadow; a small dot in the run's colour (breathing while
  thinking, amber while paused), the current step, then Pause (a 44 px circle with the pause symbol; Resume shows a
  play triangle) and a red Stop (76 px wide). Its controls are touch size (owner, 2026-11-17: "the buttons are very
  small right now"): 44 px tall at display scale 3, and at lower scales larger in logical px so they stay about 108
  panel px (7 mm; `pill_zoom(scale)` = 2.45 / scale, 1 to 1.5), so 54 logical px at scale 2. The input region is the
  pill's whole box (buttons included), and `{"op":"state"}` answers `buttons: {pause|resume|stop: [x, y, w, h]}` in
  panel px for tests. It still shows only what the agent is doing (owner, 2026-11-08): the current step, one size for
  the whole run (since 2026-11-18 the pill spans the width and the step takes what is left, ellipsized), Geist 15 px
  weight 500, present-tense words ("Tapping Sound", "Typing in Search", "Scrolling down", "Thinking"; never the typed
  text, which may be private), with the place and time above it (see "Session pill"). While thinking, a band of light runs through its words. It sits at
  the bottom, moves to the top when a target is under it and back down for a target in the upper half. The agent's
  own screenshot (`screen_look`) is taken with everything hidden for that moment (agentd `veil`, back by itself after
  3 s). The dot and the shimmering words are drawn by a layer over the pill (`Top`, `paint_top`): redrawing a widget
  inside the pill made GTK redo the whole window (15 to 30% of a core at 30 Hz).
- Cost (measured on the phone 2026-11-17, the real overlay with a fake finger): acting
  at rest 1% of a core (nothing redraws), thinking 13% (20 frames a second for the breathing, stir and shimmer),
  during motion about 40% in bursts (the frame clock, at most about 60 frames a second), paused or after the run 0.
  A real run (open Settings, scroll, tap Display): phone-agentd at 6 to 26% of a core, against about 100% for the
  overlay before. The edge glow is drawn once per size and accent into cached textures (`build_fx`, about 80 ms) cut
  into four strips along the edges; a frame draws a handful of texture nodes, no path rasterizing, and no opacity
  group (an opacity or cross-fade node made the renderer draw screen-sized offscreens every frame).
- Memory: the overlay's GPU buffers count in the unit's cgroup (shmem). With `MemoryHigh=160M` a run reached 177 MB
  and was throttled (`mem_cgroup_handle_over_high`): the pointer froze and each scroll took 5 to 13 s. The unit now
  has `MemoryHigh=288M`, `MemoryMax=416M`; the stage peaks at 138 MB.
- The owner can move the pill (2026-11-17, owner: "can we make that moveable, or able to push it off the edge ... in
  case u need to see something on screen while it works"): drag it by its words (the buttons keep their taps) anywhere
  on screen; pushed past the left or right edge it docks as a small tab with the run's dot, kept in the upper half of
  that edge (the on-screen keyboard reads the panel's touches itself, so a tab over its keys could not be tapped); a
  tap on the tab, or a drag off it, brings the pill back at that height. The place holds for the run; a new run starts
  at the bottom again. `dodge()` still moves a placed pill or tab to the other half when a target is under it.
  `{"op":"state"}` answers `buttons.pill` (the pill or tab, panel px). The input region is committed with a frame
  (`apply_region` queues one): with nothing moving, a changed region used to wait for the next frame, and a tap on the
  new tab went to the app below.
- While the on-screen keyboard is up the pill sits just above it: phone-osk reads the panel's touches
  itself, so Pause or Stop drawn over its keys typed a letter instead. agentd follows phone-osk's `Visible` property on
  D-Bus (`sm.puri.OSK0`, the squeekboard interface) and reads the keyboard's top from `hyprctl layers` once it has
  mapped (journal: `pill: keyboard up, top 724`); a pill the owner placed lower is drawn above the keyboard, and it goes
  back when the keyboard hides. Checked 2026-11-17 with a run in the browser's search box: pill at y 1284 to 1436
  (panel px) over a keyboard from 1448, a guarded tap on Stop stopped the run.
- `dodge()` queues a resize along with the new valign: Gtk.Overlay places its children from their valign in its own
  allocation, so a valign change alone left the pill where it was until a label changed, and taps on a bottom tab bar
  (Player's Music tab) were refused as under the pill (fixed 2026-11-17).
- When a run ends with an answer that is not spoken (an action the voice assistant finishes with a chime, a typed
  request with speech off, any request from the search sheet), the pill shows that answer for 5 to 12 s (about 18
  characters a second, up to four lines, a tap closes it) with no glow and no pointer, instead of a notification
  (owner, 2026-11-17: "itd be better to just show them in our computer-use UI"). agentd `{"op":"end","result":"..."}`;
  agentuse `endOwned(owner, why, result)`. The sheet then sends no notification for that turn; answers that did not
  drive the screen still notify while the sheet is closed. The voice overlay does not show an answer the pill shows
  (`sess.onPill`; both showed it, one after the other, until 2026-11-17); when no pill run was there (the brain only
  opened the app or used a switch tool), the overlay shows it as before.
Offscreen check with no unlock: the maintainer's unpublished notes draws each state over a screenshot to PNGs on the phone
(GTK on a private broadway display, nothing on screen; `SCALE=2|3`); see the maintainer's unpublished notes for the command.
Screen reads draw nothing (a sweep down the panel did until the owner dropped it on 2026-11-08; phone-agentd still
accepts op `scan` and ignores it). Since 2026-11-07 (owner: "i wanna see a cursor"): the cursor is on screen from the start of a run (it waits at the
lower middle until the first action), typed text pulses at the cursor, and swipes and scrolls end in an arrowhead.
The pill moves to the top edge when a target is under it. "Waiting for your OK" shows only while a confirm sheet
is really up (600 ms or more); a confirm that is refused at once says "Skipped a step that needs you" for 2.5 s, then
"Working"; a run that ends while running ends its record on "Finished", with any skipped step listed as a detail.
Web addresses: the `open_url` tool (`/api/agent-use/act {action:"open_url", url}`, http and https only, a bare
"drudgereport.com" gets https) opens the page in the browser with no tap and no confirm. The browser's own address bar
is phone UI that the page read does not list, so tapping it is a blind tap that needs the owner.

Pieces:
- `shell/agentd.py` (user unit `phone-agentd.service`): the hands and the overlay in one process. A virtual
  touchscreen (uinput; the phone user is in group `input`), text pasted through the clipboard (`wl-copy`, then ctrl+v
  with `wtype`; the owner's clipboard text is put back 0.8 s later) and keys through `wtype`, the overlay as a
  gtk4-layer-shell surface on the OVERLAY layer, the owner's panel read with no grab. Socket
  `$XDG_RUNTIME_DIR/phone-agentd.sock` (0600), protocol in the file's header. The overlay's pictures are made at run time
  (`build_fx`: glow strips and the pointer); `shell/agentd-assets/` holds older PNGs it no longer draws. Idle it costs nothing: the overlay's frame callback exists only from
  `show()` to the end of the fade-out, and the 1 s tick only while a run, a pause or the virtual device is there.
  Before (2026-11-07) the frame callback stayed registered and kept GTK's frame clock on its 120 Hz fallback timer
  with the window hidden: 3.6% of a core and 111 main-loop wakeups a second with no run. Now 0 and 0; during a run the frame clock runs only during motion, and a 20 Hz timer only while the agent thinks.
- `shell/agentuse.mjs` (in phone-server): reads the screen, resolves targets, applies the safety rules, sends each
  step to agentd, waits for the screen to settle and says what changed. Routes `/api/agent-use/*` (below).
- `shell/mcp/phone-tools.mjs`: the agent tools `screen_read`, `screen_look`, `tap`, `type_text`, `scroll`, `swipe`,
  `navigate` (docs/TOOLS.md).
- The browser extension (`config/chromium-webapp/bg.js` `agentSnap`, forwarded by `bar.py`) measures the page in
  front when asked. No DevTools port is opened on the owner's profile.
- The Agents app's "Using the phone" card (`shell/ui/chat.js` `renderUse`): who drives, the last steps with what
  each changed, Stop and Resume.

## Session pill (2026-11-18)

One black pill owns every agent run, from the moment the owner asks until there is a result: a question in the search
sheet, a voice request, a chat in the Agents app, an automation. Before, only screen-driving runs had the pill, and each
entry point kept its own status, so a card could still say "thinking" after the task was done. Design and owner
decisions: `port/research/agent-ui-2026-11-18/concept1.html` (bottom pill revision).

- The run registry, `shell/runs.mjs` (in phone-server): one run per request with `source` (search, voice, agents,
  automation), `prompt`, `state` (listening, thinking, acting, needs, paused, then done, failed or stopped), `label`
  (the step, in words from the action), `place` (the app or site, or Search, Voice, Claude ...), `steps`, `ask`
  (a question: `{q, choices}`), `result` (`{text, actions}`), `thread`, `turn`. It reads the events the modules already
  send (ask, assistant, chat turn, agent-use) and agentuse's pill words, so their own APIs are unchanged. Transitions
  are checked: a finished run never changes again. A watchdog (every 5 s while a run is live) ends a run whose owner
  is gone (no event for 45 s and its sheet turn, voice session, agent turn or turn scope `phone-turn-<id>[-r<n>].scope`
  not alive, on two checks 5 s apart: failed, "Lost track of the task"; a check that fails or times out never ends a
  run); a search or voice run that handed its work to an agent turn lives as long as that turn; a question nobody
  answers for 30 minutes stops the run ("No answer, stopped"); nothing runs past 40 minutes: the cap stops the run's
  screen run, sheet turn or voice session and its agent turn (failed, "Took too long, stopped"; before 2026-11-21 only the
  label said so, issue #5bc7920b). Runs are kept in
  `~/.local/share/phone/runs.json`: after a server restart a run whose owner did not survive becomes failed
  ("Interrupted: the server restarted") instead of staying live. A run on an agent turn keeps its turn key (turn ids are
  unique across restarts), so the turn `resumeTurn` carries on keeps feeding it, and that turn's end is the run's end
  (2026-11-21: before, the resumed turn's steps and end missed the run, which then ended "Lost track").
- Labels come from the action, never the model's prose, a coordinate or typed text: "Opening cnn.com", "Tapping
  Display", "Typing in Search" (or just "Typing"), "Reading the screen", "Running a command", "Checking cnn.com",
  "Waiting for the AI". The end line is the run's summary ("Opened cnn.com", "Changed a setting"), else the first
  sentence of the answer, else "Done".
- The pill is phone-agentd's bottom pill (op `session`). It spans the width (10 px from each side) and sits 8 px above
  the home bar's 28 px gesture band, so a swipe that starts on it moves it, never goes home or opens the assistant.
  It has two lines: the small grey line is the place and time ("Settings · 0:12", "Messages · waiting", "Browser ·
  9 s", "+1" with another run), the main line is the step. With a screen run going it is the computer-use pill as
  before (glow, pointer, Pause, Stop). With none, the same pill shows the run alone: no glow, no pointer, a dot in the
  state's colour that breathes while thinking, a check when done, a grey square when stopped, "!" when it failed or
  needs the owner, and one button for the state (Stop while working, Reply when it needs you, Undo or Open when done,
  Retry when it failed). It is black in every state. A finished run shows 4 s (6 s with Undo or Open), 8 s failed,
  3 s stopped, then folds.
- Where the pill steps aside: while the search sheet is open (it shows its own answer and question), for voice runs
  that never used the screen (the voice overlay shows them), and while the Agents app is on screen (the app shows its
  runs; `apps/agents/main.js` sends `POST /api/runs/watch`). The status bar dot stays.
- Moving it keeps the old rules: drag it by its words anywhere up or down (it snaps back to full width), push it past
  a side edge to dock it as a tab, it rides above the keyboard and `dodge()` moves it off a target. Every run starts
  at the bottom; a place holds only for that run.
- The card: a tap on the pill's words or a flick up grows it upward into a card with the request in the owner's words,
  the last steps and the controls (Pause and Stop while working, Chat for Agents app runs, Reply when it needs you,
  Undo, Chat and Ask more when done, Retry when it failed). A tap on the card or a flick down folds it; a flick down on
  the folded pill hides the run for now (the status bar dot stays). With two runs there is still one pill: the most
  urgent first (needs you, acting, thinking, then the newest) and a sideways swipe switches. Needs you opens the card
  once by itself when the question has choices ("Sam Park or Sam (work)?", Yes and No for a yes-or-no question); a
  choice is the answer. Reply opens the search sheet with the question (type or dictate there) or, for voice, listens.
- Haptics only at the start, for Needs you and at the end (owner, 2026-11-18), for runs the pill shows.
- Buttons answer on agentd's event line as `{"ev":"run","id","action"}`, which agentuse hands to runs.mjs. Pause is
  only for screen runs; Resume stays the owner's tap on the pill (no HTTP resume).
- Status bar: a 6 px dot right of the clock on the home page while a run is live (warm while it needs you;
  `shell/ui/livepill.js`). Nothing near the camera. Not yet in phone-shell.py's bar over apps.
- Not done yet (phases 5 and 6): the lock screen and always-on surfaces, games starting tucked, "Remember where I put
  it", the long-press quick menu, label motion (slide on change, skip steps under 400 ms), retiring ask.js's own status
  and duplicate notifications.

## How an agent uses it

1. `open_app` to reach an app (faster and surer than finding its icon).
2. `screen_read`: one line per element, top to bottom: `e4_7 button "Search" (540,212) [focused]` is element 7 of
   screen read 4, its role, text, center in panel pixels (1080x2412 portrait) and flags (editable, focused, on/off,
   password, disabled, scrollable). The first line names the source, app, title and the URL in the browser.
   A secret field (type password, or autocomplete current-password, new-password, one-time-code, cc-number, cc-csc)
   is never read: it shows its aria-label or placeholder, else "Password", never what is typed in it (`theme/ui-walk.js` isSecretField, `config/chromium-webapp/bg.js` pageSnapshot, and `tidy()` drops any value left on
   a password element; tests `shell/test/secretfields.test.mjs`, `tools/harness/secret-fields.mjs` in WebKit). A field
   seen as secret once keeps a `data-phone-secret` mark, so a "show password" eye that makes it type=text does not
   reveal it, and a text field named like a secret (password, PIN, OTP, card number, CVV, security or verification
   code) is one from the start. Text the shell marks `data-phone-secret` (the Wi-Fi share sheet's shown password)
   reads as "(hidden)".
3. One action: `tap {id}` (or `{text}`, or `{x, y}`; `long:true`), `type_text {value, id|field, submit, replace}`,
   `scroll {dir, amount, id}`, `swipe {x1, y1, x2, y2, ms}`, `navigate {to: back|home|recents}`.
4. The answer says what was done, what changed (`app`, `title`, `url`, `scrolled`, `new: "..."`, `focus`) and the new
   screen with fresh ids. Check it before the next step. Ids from an older read are refused.
5. `screen_look` adds a JPEG at half the panel size (540x1206; grim runs with `-s` display scale / 2, and the answer's `picture {width, height, factor}` says what it really is: multiply picture positions by `factor` for tap x/y) for models that see images (layouts, pictures, games, apps without elements).

Where the elements come from, by the app in front (`hyprctl activewindow`):

| In front | Reader | Notes |
|---|---|---|
| Home screen, the phone's web apps, Settings, sheets | the home page's own dump (`GET /api/ui-text`, app.js `uiDump`) | exact; boxes already in panel px |
| Browser tabs and Chromium web apps | the extension's page snapshot | CSS px to panel px through the window box and the page zoom; elements under others are left out |
| GTK and other native apps | AT-SPI, read by one resident child of agentd (`agentd.py --a11y-serve`: killed when a read passes 5 s, leaves after 90 s without a read, started again by the next read; measured 2026-11-15 on the phone: about 200 ms a read with a child per read, 35 to 85 ms from the second read on) | GTK4 window-relative extents plus the window position: UNVERIFIED on the phone |
| Android (Waydroid) | `uiautomator dump` in the container (`sudo -n waydroid shell`); after an action on an Android screen, one read 700 ms later instead of the compare loop (a dump takes seconds) | Android px scaled to the window: UNVERIFIED; needs phone-sudo to allow it |
| Anything else | `screen_look` | the model reads the picture |

## The owner always wins

- A run exists only inside a session the owner started: a running chat turn or a voice/typed assistant session
  (`ownerSince` in server.mjs). Nothing else can start one: phone-agentd refuses every step without a run, and there
  is no begin route.
- **Stop** on the pill (or on the Agents app's card, or `POST /api/agent-use/stop`) lifts the finger mid-gesture,
  refuses every later step and stops the agent's chat turn and the voice assistant. A
  new run needs a new request from the owner (a new "hey computer" or chat turn), and gets the phone at once: the
  stopped turn never does (until 2026-11-08 there was also a minute's wait, which kept the owner's next voice request
  off the phone).
- **Touching the screen never pauses or stops a run** (owner, 2026-11-08). A run ends when its task is done, on
  **Stop** (the pill or the Agents card). The pill's **Pause** button, an
  explicit tap, holds it until the owner's **Resume** on the pill: there is no resume route or socket op. A pause
  nobody answers becomes a Stop after 5 minutes and stops holding the screen on after 60 s. Since 2026-11-17 the pause holds the agent's turn too: a step asked for while paused waits in `act()` (agentuse.mjs)
  until Resume, then runs; a step the pause cut short answers `resumed` (read the screen again, it may not have
  happened); after 50 s still paused it answers `paused` ("call the same action again"), below the phone tools' 60 s
  request limit. The voice session's watchdog counts a paused run as busy. Before, the brain got "paused", wrote its
  answer and its end ended the run, so Resume never had anything to resume. The same holds for the search sheet's
  turns (shell/ask.mjs), which go through the same act(). (Earlier the same day a
  finger landing paused the run, then a 0.6 s hold or a 60 px drag did; both are gone, and agentd no longer reads
  the touch panel at all.)
- Limits per run: 300 steps and 40 minutes, then it stops (80 and 10 until 2026-11-08, 30 minutes until 2026-11-21: long tasks stopped halfway; 40 is the one cap, shared with the run registry, the voice brain and a voice task).
  A stop by a limit or an unanswered pause tells the agent which one it was ("The run was stopped (limit ...), not by
  the owner"); only the owner's Stop or the power key reads "The owner pressed Stop" (2026-11-21, issue #6fa8c06b:
  the agent told the owner they had pressed Stop). Any stop keeps that turn off the phone; a new request is not held.
  The voice brain may take 100 tool steps per answer (24 before) and 40 minutes (15 until 2026-11-20); its session stays up while the
  brain is active (a tool call or text in the last 90 s), whichever tool it uses. A run ends 60 s after its last
  step (25 s before), or at once when its owner is done. Every early end is logged ("session ended early: ..." in
  phone-server's journal).
- Each run has an owner: the voice session (`voice:<id>`, the MCP with `PHONE_TOOLS_ROLE=voice`)
  or the running chat turn (`turn:<id>`); the latest caller to act owns it. The voice brain's answer or Stop ends its
  own run (the pill, glow and screen hold used to stay 60 s after the "done" chime, and the follow-up listen showed
  no glow); a chat turn's end ends only its own run, so a background task finishing no longer cuts a voice run.
  An answer after the brain drove the screen (any phone_screen_*, tap, type, scroll, swipe, navigate, open_app or
  open_url call) ends the voice session too: no follow-up listen, the owner stays on the screen the task ended on
  (owner, 2026-11-17: "make sure it stops computer use when it completes what u asked it to do, instead of going back
  to voice input"; assistant.mjs `droveScreen`). Plain questions keep the follow-up. The search sheet closes when the
  run starts; its answer comes as a notification.
- A question back in the middle of a task does not end it (owner, 2026-11-17: "if it asks u a question before proceeding
  it just stops before u can reply"). When the brain's answer after phone use ends in a question ("Which song should I
  search for?"; `asksOwner` in assistant.mjs), the run is held (`holdRun` in agentuse.mjs): the pill says "Waiting for
  you" and holds still, the glow stays, the event carries `waiting: true`, and phone-agentd hears from the server every
  40 s so it does not end the run as an orphan. Voice: the question is spoken, the assistant overlay takes the screen
  back to show it, and the session listens 12 s for the answer (trigger `reply`, not counted against the three
  follow-ups); the answer goes to the same conversation, and its first step goes on with the same run ("Going on with
  your answer"). A typed answer works too: `POST /api/assistant/ask {text, continue: true}` while the session listens.
  The search sheet: the server brings Home to the front and the sheet opens again with the question, "Your answer" in
  the field and Stop; Go sends the answer whatever it looks like, the app the run was in comes back to the front
  (`hyprctl dispatch focuswindow`), the sheet steps aside again and the brain goes on. Nobody answers: the run ends 3
  minutes later (`WAIT_ANSWER_MS`, step "Ended: no answer to the question"), or at once when the voice session ends.
- The overlay's colour is the effective `--accent` (the last one in theme/theme.css, so the dynamic theme's
  wallpaper colour wins over the default; before 2026-11-17 agentd read the first, the default grey).
- Restarts: if phone-agentd restarts mid-run, its next answer is "norun"; the server begins the run
  there again once and redoes the step (before, every later step answered norun until the idle end). If phone-agentd
  is down the run ends on the server, so the next step starts a new one. If phone-server dies mid-run, phone-agentd
  ends the run after 90 s with no request from it (`ORPHAN_S`), so the overlay, glow and power-key watch go.
- phone-agentd fails closed: without the power key to watch (so the owner could not stop it) it starts no run. It
  reads only the real key (never a virtual input device).
- Every injected step is logged (journal, and `/var/log/phone-input.log` in phone-input/guard.py's format when
  writable); typed text is logged as its length only.
- The overlay takes no touch except on the pill: its input region is the pill's rectangle only. A tap aimed under the
  pill first moves the pill to the other edge and waits up to 1.5 s for it to get there (0.25 s before 2026-11-17: taps
  on Photos' bottom tab bar were refused again and again); only a target it still covers is refused.
- Nothing runs while the phone is locked (`$XDG_RUNTIME_DIR/phone-locked`), the screen is not on, or a "Confirm it's
  you" prompt is up (`phone-auth-prompt`, or `auth.active()` in the server). The agent never touches the lock screen
  or the passcode, and the overlay hides while the lock screen or that prompt shows.
- While a run lasts, an idle inhibitor (`who=phone-agent`) keeps the screen from dimming, timing out and going to the
  always-on view under the agent (the logs' top failure before this). It ends with the run, when its owner (the chat
  turn, the voice session) is done, and the normal timeout applies again at once. Since 2026-11-18 a pause between two
  steps no longer ends it: while the owner's request is still going, a run with no step for 60 s (the model thinking or
  reading a page) stays, up to 10 minutes without a step, and agentuse sends agentd a `scan` each minute so its 90 s
  orphan check does not end it. Before, a run ended 60 s after its last step and gave the screen back to the timeout
  mid-task. Requests that never touch the screen (a web search, building, file work) take no run and no hold: the
  screen sleeps as usual and the turn's sleep inhibitor keeps them going.
- **Locking mid-run pauses it** (owner, 2026-11-18: after an AOD and a fingerprint unlock the phone "was on the home
  screen"). The power key during a run no longer stops it: agentd pauses it as "Paused while locked" and resumes it by
  itself once the phone is unlocked and lit (its tick, 2 s after the key at the earliest, so a long press for the power
  menu just goes on). A press that only wakes the lock screen does nothing; during the pill's Pause the key still stops
  the run. Any other lock (the lock button, `POST /api/lock`) is waited out in agentuse's `held()`. Either way the
  agent's call waits up to 50 s and answers `paused` ("call the same action again"), the screen hold is dropped while
  locked, the voice session is kept (assistant.mjs `driving()`), and after the unlock the app the run was using (the
  last window a screen read found in front, `runState.appAddr`) is focused again, since locking always goes Home.
  Locked for 5 minutes, the run ends. Stop stays on the pill and the Agents card. Since 2026-11-18 (pill1 lane) a step
  the lock cuts short (agentd answers `locked` or `screen` while the touch is under way) waits for the unlock too and
  then answers `resumed` (read the screen again), and a screen run from the search sheet no longer stops when the
  phone locks (ask.mjs stopped every answer on a lock; answers that do not use the screen still do).
- A server restart mid-run kills the agent's turn and its hold; the new server ends the run phone-agentd still shows
  (`init`), so the pill and glow do not claim work for agentd's 90 s orphan wait. Pushes that restart phone-server
  must wait for the maintainer's unpublished notes (2026-11-18 13:58: a push restarted it 2 s into the owner's browser run).
- Never typed: password fields (refused; the focus is read again right before typing, and typing into no known field
  is refused). Never done without the owner's finger or passcode on the OS prompt (`authConfirm`, shell/authconfirm.mjs,
  fingerprint lane): taps on a control whose label starts with paying, buying, ordering, sending, posting, deleting,
  clearing, discarding, installing, signing in or out, calling, allowing, approving, authorizing, accepting, sharing
  or selling (`riskyLabel` in agentuse.mjs; a text field with no name is not "unreadable", since a tap there
  only places the caret, cu lane 2026-11-17: a button-like control, or a link of at most two words, with a
  label of five words or fewer that starts with the verb; "Post Malone", "Call of Duty" and "Order history" are titles,
  not actions, and a cookie banner's Accept is not asked), taps on a control with no readable text or on a point
  that is no listed element (except on a screen with no readable elements at all), and Enter outside a search or
  address field. The model cannot vouch for the owner (there is no `confirmed` parameter). Until the prompt exists,
  these steps answer `needs_owner` and the agent tells the owner to do them.
- Agent trust (shell/agenttrust.mjs, docs/SECURITY.md decision 8): the owner's setting in Settings > Privacy
  > "While an agent works" can answer the steps above without the sheet. The default is "Don't ask while an agent is
  working": no sheet while the phone is unlocked, a passcode is set and a run the owner started is going (a chat turn,
  an Ask task or a voice session). The other modes are "Ask once every 15 minutes" (one fingerprint or passcode OK,
  then no sheet for 15 minutes or until the phone locks) and "Always ask". The step list says "Allowed without asking
  (...)" in place of "Asking you to confirm". A payment always shows the sheet: a tapped label starting with pay, buy,
  purchase, checkout, place order, subscribe, donate, transfer, send money, sell or tip, or for an unlabeled control and
  for Enter, any such control on the screen (`moneyOnScreen`). The agent can't change the setting: making it looser
  needs the owner's fingerprint or passcode.

## Finding a target further down

`tap {text}` with a text that no element on screen reads scrolls down (half a screen at a time, at most 4 times,
stopping when the list no longer moves) until one does, then taps it; the step says "scrolled down to find it" (cu lane,
2026-11-17, `seek` in agentuse.mjs). Ids never scroll: an id is a place on the screen that was read.

## Typing

Since 2026-11-17 (cu lane) `type_text` pastes: the text goes in whole, exactly as given. Typed key by key (wtype in
chunks of 24, a new virtual keyboard each run) a character could drop and anything past U+FFFF came out wrong:
the maintainer's unpublished notes in the browser's search box, 5 of 9 strings exact before ("; " lost from a 106 character
string, an emoji typed as U+F44D). A terminal (foot, kitty ...) and Android still get keys (`typeMode` in
agentuse.mjs: ctrl+v is not paste there, or the clipboard is the container's). `replace: true` selects all first
(ctrl+a), so the text replaces what the field holds. After typing (without submit) the field is read back: when it
reads something else, the step's `changed` starts with `the field now reads "..."` and the brain is told to type it
again with replace (`typedCheck`; the browser's reader cuts values at 80 characters, so a long cut value counts).
The paste puts the owner's clipboard back 0.8 s later and never shows on screen: no Copied pill for the agent's text or
the restored clipboard, and the keyboard's clipboard list never gets the agent's text (docs/TEXT-EDITING.md).

## Gestures the finger does

Taken from phone-shell.py's own thresholds (logical px, times the display scale):
- back: from x = 0.3 x 16 px at 55% height, 104 px inward over 260 ms (Back arms at 64);
- home: a flick from the bottom 28 px strip up to 62% height in 170 ms (home needs 0.35 px/ms at the lift); if
  the screen is not home afterwards the server also sends `/api/navigate {view: "home"}`;
- recents: the same start, a slow 520 ms drag and a 450 ms rest;
- scroll: a 420 ms drag of `amount` of the screen with a 90 ms rest before the lift (no fling, so the distance is
  predictable).

## The voice assistant

The brain's prompt (agents.mjs `VOICE_PROMPT`) tells it to do in-app requests itself with these tools ("search
YouTube for...", "play ... in ...", "look up ... in the browser") instead of handing them to a task or telling the
owner to do it. Its step limit is 24 and its time limit 3 minutes; each screen step keeps the voice session alive
45 s past its 60 s cap. While a run is on, the assistant's own overlay lets go of the screen (it would take the
taps) and comes back for the answer (`shell/ui/assistant.js`, `driving`).

## API

- `GET /api/agent-use/screen[?shot=1]` -> `{ok, snap, source: home|browser|native|android, app, title, url?, scroll?, elements, text, readError?, shot?}`; 423-like `{ok:false, code: locked|screen|auth}`.
- `POST /api/agent-use/act {action: tap|long_press|type|scroll|swipe|navigate|key, id?|text?|x,y, value?, submit?, dir?, amount?, to?, title?, by?}`
  -> `{ok, did, changed, screen: {snap, text}}` or `{ok:false, code: locked|screen|auth|norun|stopped|paused|needs_owner|refused|target|busy|noguard|bad, error}`.
- `POST /api/agent-use/end`, `/stop`; `GET /api/agent-use/state`, `GET /api/agent-use/log`. No begin and no resume over HTTP.
- `POST /api/agent-use/browser {id, snap}`: the extension's answer (its origin is allowed on this path only; matched by request id).
- Event `{type: "agent-use", state: running|paused|stopped|idle, title, by, started, steps: [{at, kind, text, changed?}]}`.

## Speed (2026-11-08)

The 20-task bench (typed requests to the voice brain, each checked against the phone's real
state): median 6.4 s a task before, 4.65 to 4.94 s in three runs after, 20 of 20 each time. What a task spends:

- About 1 s per model turn (the first text 0.7 to 1 s after the prompt), two or three turns a task.
- After each action, the wait for its effect (`settle` in agentuse.mjs): a read every 140 ms from 160 ms; once the
  screen differs from what the agent last saw, two reads in a row that agree end it; unchanged after 0.9 s it ends
  too; 1.6 s at most. Reads are compared without their element ids (each read numbers its own, `e5_7`): with the ids
  no two reads ever matched and every settle ran to its cap, which made a tap 2 to 2.7 s. Now about 1 s.
  `open_url` waits for the new page (its site and a new URL) for up to 3 s, so the old page still showing is never
  the result. `open_app` with `read:true` polls the same way (0.7 s, a fixed 0.9 s wait before).
- The glide 150 to 340 ms; typing waits only until a field has the focus; the virtual finger is created when the
  run starts, in the background (the first tap used to wait 0.6 s for it).
- Timing: every act step in `/api/agent-use/log` has `ms {act, settle, reads}`, and `POST /api/assistant/ask` returns
  `trace {brainAt, steps}` (each model step, tool call and the first text, ms from the prompt).
- A focus move is not the effect of a tap (2026-11-21): a tap on a home icon moves the focus to it at once and
  opens the page a few hundred ms later, and settle used to end on the focus move ("focus: Settings", home still up).
  Now a change that only moves the focus mark onto something that is not a field counts as no change (`contentOf`), so
  settle waits for the page (1.07 s, 5 reads on the phone); a field taking the focus still ends it at once.

Long runs on the phone (2026-11-21, display scale 2.4, compact screen text after actions since 982f82b):
- Calculator, 30 taps (one key per tap, through `tap_sequence`): 29.3 s for the request, act plus settle median 546 ms,
  p90 740 ms per tap, context 17,888 tokens at the end, answer right (435).
- Settings walk, 24 steps each its own model turn (open 12 sections, back after each): 67 s, act plus settle median
  1.28 s, p90 1.32 s per step, about 2.8 s a step with the model's turn; context 36,944 tokens at the end, under the
  40k cap of a voice conversation. A page change in the same app still returns its whole list ("new: ... +24").
- `screen_look` at scale 2.4: the picture is 540x1206, factor 2; the model tapped the Settings icon from picture
  coordinates (87,812 -> 174,1624) and it opened.
- Stress (`stress.mjs`, Stop mid-step, a session after Stop, back to back, agentd restart mid-run): 56/56 (7 rounds).
- Native read, Nautilus (GTK4): the window position and the toolbar and bottom-bar boxes match the screen; the icon
  grid's cells (`table_cell`) come back about 40 px left of the drawn cell and narrower, their centres still on the
  icon. First read with a cold helper 1.18 s.
- Android read (Waydroid, Calculator): fails. `uiautomator dump` is killed at start inside Android (rc 137,
  `Launcher.<clinit>`: "could not find method ... Launcher.main"), so the read answers "uiautomator dump failed" and
  the agent has only `screen_look` there.

## Test

The battery (cu lane, 2026-11-17): a script (not published), copied to the phone's `/tmp/cu` and run as the phone user inside
a phone-lock hold: `node /tmp/cu/battery.mjs --mode voice|sheet --tag NAME --tasks S1,B1,...`. 35 tasks (Settings,
browser, web apps, YouTube in the browser, Notes, Clock, Files, Photos, Calculator, several steps, questions back to the
owner, exact typing through a page's search box, scrolling to read), each sent through the real entry point
(`POST /api/assistant/ask {speak:true}`, an answer with `{continue:true}`; or `POST /api/ask`), checked against the
phone's state (notes, timers, alarms, toggles, the page's URL, the answer), then cleaned up (notes, timers, alarms,
toggles, the windows it opened, by address). Results in `/tmp/cu/res-NAME.jsonl`; the maintainer's unpublished notes makes the
table. 2026-11-17: voice 27/35 before the cu fixes, 35/35 after (Q1 and Q4 after a second fix); questions back 0/4
before, 4/4 after; log in
 Typing alone: the maintainer's unpublished notes (the hands only, read back from the field).

- Mac or phone, no device needed: `node shell/test/agentuse.test.mjs`, `python3 shell/test/agentd_test.py`,
  `node shell/test/phone-tools.test.mjs`.
- On the phone, unlocked, owner present: `curl -s -H @$XDG_RUNTIME_DIR/phone-api-header $PHONE_API/api/agent-use/screen | jq -r .text`,
  then `POST /api/agent-use/act {"action":"scroll","dir":"down"}` on the home screen.
- Rollback: `systemctl --user disable --now phone-agentd`; the tools then answer "phone-agentd is not running".

## Not done yet

- Live checks on the phone (all of the overlay, the finger, the AT-SPI and Android readers): need an unlocked phone.
- The 10-task benchmark before and after.
- The OS confirm sheet itself (fingerprint and passcode lanes); wired in already (`authConfirm`, `authActive`), it
  answers `unavailable` until then, so risky steps are not done at all.
