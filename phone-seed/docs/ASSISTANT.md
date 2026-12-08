# Voice assistant

Say the wake word ("Hey <name>" or "OK <name>", where the name is the agent's: "Agent" unless the owner renamed it,
below), hold the power key, or tap "Ask something" in Settings > Agents. A chime and a tap of the vibrator, the screen edge lights up (one calm colour, the theme's
accent toned down like the phone-use overlay's; it breathes with your voice; a multicolour plasma until 2026-11-17), you speak, the
answer is spoken back. Unambiguous device commands are handled on the phone itself, instantly and
offline; everything else goes to one planner, the voice agent, which has the phone's tools and decides
whether to answer, read the phone, act, or hand a bigger change to a task. Nothing leaves the phone
except what the model and the agents send.

Server: `shell/assistant.mjs` (brain in `shell/assistant-intents.mjs`). Overlay:
`shell/ui/assistant.js` + `assistant.css` (loaded by `overlay.html`). Settings page:
`shell/ui/settings-assistant.js`. Native helpers and models: `~/.local/share/phone/assistant`
(`bin/phone-voxd` for the wake word, the classic voices and streaming speech to text,
`bin/phone-pocketd` for the natural voices, `sherpa/`, `models/`, `config.json`), built from
`port/assistant` (`build.sh`, licenses in its README).

## Pipeline
1. Trigger: wake word (`phone-voxd kws`, below), `POST /api/assistant/start` (power key long
   press, Settings, a swipe up and in from either bottom corner when `cornerSwipe` is on: the outer 24% of the bottom
   bar on each side, docs/SHELL.md "Corner swipe"), or `POST /api/assistant/wake`.
2. Haptic `tap` and a two-note chime; the microphone opens while the chime plays (27 to 56 ms after the
   start, so words said over the chime count), listening through voice typing (`shell/dictation.mjs`,
   `client: "assistant", stream: true`; 5 s with no speech gives up). The TTS voice loads in
   parallel. A streaming recognizer (`phone-voxd asr`, NeMo fast conformer transducer, 80 ms
   chunks) hears the audio as it comes, so the partial text in the overlay is live and the text
   is ready when you stop talking. The end of the turn (since 2026-11-08, owner: "it starts before I finish
   talking"; the numbers below the list are the older, eager ones): 1.3 s of silence by default; 0.8 s after a clear
   complete device command; 0.9 s after a finished question; 2.2 s when the words so far stop on a filler or a word a
   sentence cannot end with ("um", "and", "the", "to", a comma: `soundsUnfinished`); 30 s of speech at most. During a
   phone-use task the assistant says nothing: a finished sentence waits 0.4 s for a tool call, and after the first
   phone-use tool only the final answer is spoken (`sentenceSpeaker`). Before:
   - a clear device command (time, date, battery, timers, toggles, volume, brightness, mute,
     open an app, never mind) ends after 350 ms of silence and its streamed text is used as is;
   - anything else (questions, alarms, weather) ends after 700 ms of silence and goes through
     whisper base.en for accuracy. Whisper starts on the audio after 240 ms of silence, so its text
     is usually ready when the 700 ms are over; if you talk on, that pass is thrown away. When the
     streamed text is wrong but whisper's text is a clear device command, the turn ends as soon as
     whisper is done (400 to 480 ms of silence).
   Which recognizer's text is used is a rule, not a guess: the streamed text is taken only when
   `parse()` reads it as a complete local command (the grammar is the check that it was heard right);
   anything else uses whisper, which is the more accurate of the two on open speech (2026-10-22, the
   virtual mic, 12 Samantha clips: whisper word for word right on all 12 with an encoder context of 384;
   the streamed text got 5 of 7 questions wrong in at least one word: "like kernel ... the c p you ride
   now", "hello datty xt ... says high", "until that last change"). Whisper is given at least 384 of
   encoder context (`MIN_AUDIO_CTX` in dictation.mjs): the helper's own size for short clips (128 to
   224) looped on "Turn off do not disturb" (220 words), cut "Cancel the timer" to "cancel" and heard
   "Disturge", at 150 to 230 ms; 384 costs 330 to 435 ms, which still fits between the speculative pass
   (240 ms of silence) and the 700 ms end. Kept as fallbacks: whisper with no answer after 8 s, or a
   looping answer, gives way to the streamed text, and the helper is killed (a looping pass used to grind
   on at 115% CPU for minutes and every later request waited behind it).
   Since 2026-11-17 (owner: "doesn't dictate very well, misspells stuff a lot") the second recognizer is Parakeet TDT
   0.6B v2 (`phone-sttd`, docs/VOICE.md "Models"), not whisper base.en; "whisper" in `source` and `whisperText` now
   means that pass. On 372 test clips it made 11.5% word errors against whisper's 16.2% (babble
   19.4% against 31.0%) in 222 ms against 358, with punctuation and capitals. The final model runs on cores 4-6 (3
   threads) and the streaming recognizer alone on core 7: sharing cores 4-7, the speculative pass starved the streaming
   recognizer, which then gave no words for short commands ("Open Spotify"), and the turn waited out the no-words grace
   (end of speech to text 3.4 s instead of 0.9 s). The wake word's second check still uses whisper base.en.
   Since the same evening the final text also goes through the name pass (`shell/speechfix.mjs`, docs/VOICE.md
   "Names"): a near miss after "call", "text", "open", "turn on" and the like snaps to an installed
   app, a contact or a phone word ("Call Tobias Lindfist" -> Lindqvist, "Restart Hypolend" -> Hyprland). On 726 test
   clips 18.9% -> 17.6% word errors (names 22.4% -> 16.0%), no ordinary sentence changed; about 1 ms. The final event's
   `fixes` says how many spans it changed.
   Since 2026-11-07 ("hey computer barely hears me"; bench in the maintainer's unpublished notes, 10 requests said right after
   the wake word with no pause, quiet and with steady noise at -40 dBFS):
   - Pre-roll: the wake listener's audio now passes through phone-server (pw-record -> node -> the spotter, 40 ms
     reads), which keeps the last 3 s. A wake session's request starts 2 s before the hit (the whole "hey computer"
     and anything said after it) and the listener's live audio fills the gap until the noise-suppressed Voice source
     delivers (`dictation.mjs` setPreroll). The wake phrase comes off the text (`dropWakePhrase`: any one short word
     before the last wake word, since whisper writes "Hey computer" as "Pay computer"); wake sessions only.
   - Words decide the end too: when the streaming recognizer gives no new words for 1.5 s while sound goes on (a TV,
     music, a fan), the turn ends at the last words; sound with no words for 3 s is noise and listening goes on.
     Before, steady noise held every turn to its 15 s cap and whisper then got 15 s of mostly noise.
   - Measured, word error rate: quiet 51% -> 1.8% (exact 0 -> 9 of 10), noise 66% -> 3.6% (0 -> 8 of 10); noisy turns
     16.0 s -> 4.1 s median. What is left is spelling ("mum", "Razorback").
   - 2026-11-07 evening: the first push (d206506) never reached the owner's ears working, because dictation's recorder
     sent Sun AU, not raw PCM (docs/VOICE.md, fixed in 302de6e), so it was reverted and re-landed after an A/B through
     real pipes on the phone (null sink, the real dictation.mjs, request started 90 ms after the hit as in real wake
     turns). With 200 ms wake reads the word right after "computer" lost its start
     (the bridge stopped before the wake side had delivered the audio up to the microphone's first data), so the reads
     are 40 ms. Quiet: old path 32.7% WER (1/10 exact), this 5.5% (7/10). Noise: 34.5% (1/10) against 5.5% (7/10),
     turns 4.9 s -> 3.9 s median. The ring starts on a whole sample and the join drops a dangling half sample
     (`ringPcm`, `evenCarry`, shell/test/wakepreroll.test.mjs). A pre-roll request that still comes back empty is
     transcribed again from the request microphone alone and logged loudly ("PRE-ROLL REQUEST CAME BACK EMPTY").
   - Diagnosis: each turn's journal record (`assistant: {...}`) has heard.why (silence, words stopped, max, no-speech),
     audioMs, noise, prerollMs, timings, the route and the tools, with the lengths of what was heard and said
     (`textChars`, `replyChars`, `heard.streamChars`, `heard.whisperChars`), never the words themselves: the journal goes
     into bug report bundles. The words, and the last request's audio in
     `$XDG_RUNTIME_DIR/phone-last-request.raw` (16 kHz s16 mono, tmpfs, mode 600, overwritten by the next request),
     are kept only with the debug log on: `POST /api/assistant/config {"debugLog": true}` (off by default; turning it off
     removes the audio file). Settings > Agents > Voice says which is on. The last 5 records, words included, stay in
     memory for `GET /api/assistant` (`last`) and go when phone-server restarts.
3. Brain, two layers.
   - Fast path, on the phone: `assistant-intents.mjs` `parse(text)` takes only unambiguous commands:
     time, date, the battery level, weather with a place and a day, timers (set, cancel), alarms,
     flashlight, Wi-Fi, Bluetooth, Do Not Disturb, brightness, volume, mute, opening an app by its name,
     undo, mods (below), and "never mind". It answers in 1 to 40 ms, works offline and draws the rich cards (weather,
     timer, battery, time). Each one calls the same `/api/*` route the matching phone tool calls
     (`shell/mcp/phone-tools.mjs`, docs/TOOLS.md), so there is one implementation per capability.
     A question is never an action: after the time, date, battery level and weather checks, anything
     that starts like a question ("is bluetooth on", "what alarms do I have") goes to the brain (a
     question once switched Bluetooth on). "Open X" where X is not an app, and battery questions other
     than the level ("how long will my battery last"), go to the brain too.
     Weather takes a place and a day ("weather in san francisco california right now", "will it rain
     in london this weekend"; `weatherQuery` and `weatherSay`): the place is looked up with Open-Meteo
     geocoding (`geocode` in weather.mjs), an unknown place is said plainly, no place means My Location.
     `voiceWeather` never starts the GPS and waits at most 1.5 s for the Wi-Fi lookup; a weather question
     in the streamed text already warms the location, the forecast and the place lookup while you talk.
   - Everything else goes to the voice agent (`agents.mjs` `voiceAsk`): the "voice" agent on the
     resident OpenCode server, in its own directory `~/.local/share/phone/assistant/agent` (no
     AGENTS.md), model `opencode-go/claude-haiku-5-5` with thinking off (`config.model` overrides it),
     text streamed token by token so the first sentence is spoken while it writes. Its tools: web
     search and fetch, and the phone tools from the MCP server `shell/mcp/phone-tools.mjs` (registered
     in that directory's `opencode.json`, written by agents.mjs; OpenCode names them `phone_<tool>`).
     It decides by itself: read tools (`phone_device_status`, `phone_list_apps`, `phone_notifications`,
     `phone_alarms_and_timers`, `phone_weather`...) for questions about the phone, act tools
     (`phone_set_toggle`, `phone_set_level`, `phone_open_app`, `phone_timer_set`, `phone_media`...) for
     quick reversible actions, `phone_phone_task` for open-ended changes, `phone_undo_last_change` to undo.
     There is no keyword routing (the old `voiceRoute`, `DO_VERBS`, `PHONE_WORDS` and the HANDOFF
     reply are gone). Each question starts with a context line, the time with its time zone, the coarse place (town, region, how it was found and how old; no coordinates; from what is already cached, so it never starts the GPS or waits for the network; Location off is said, with any internet-provider guess labeled; `placeLine` in assistant-intents.mjs) and a compact phone state read
     while you finish speaking (`device.mjs` `snapshot`, about 100 to 180 ms; kernel, CPU and case
     temperature, battery with its time to full or to empty, Wi-Fi, Bluetooth, volume, media, brightness,
     modes, the app in front and the open apps, background ones included, up to six names), so "how hot is
     the CPU", "how long will my battery last" or "which apps are open" needs no tool
     round trip (about 1.3 to 2.5 s of model time saved; without the battery estimate a new conversation
     called phone_device_status every time and first audio took 4 to 9 s, 3.5 to 3.7 s with it; "which apps
     are open" went from 4.7 s with phone_running_apps to 2.2 s, 2026-10-22). Anything about where the owner is beyond the town (coordinates, distances,
     "find a coffee shop") goes through `phone_get_location` and `phone_lookup_place` (docs/TOOLS.md, docs/GPS.md),
     with web search for shops and streets. Text the model
     writes before a tool call is not spoken (it was thinking aloud: "This is a file change, so it goes
     to a task"); the answer is what comes after its last tool call. A web search says "Let me check."
     first. The question and answer are added to the Voice chat as a note.
     After an answer to a request that drove the screen (phone use), the session ends with no follow-up listen
     (owner, 2026-11-17), unless the answer is a question back to the owner: then the run waits ("Waiting for you"
     on the pill), the question stays on the overlay and the session listens 12 s for the answer, which goes on
     with the same task (docs/AGENT-USE.md); that answer never goes to the command parser ("pick up the keys at 5"
     is the note's text, not an alarm). That holds too when the brain asks before its first tap (it only opened the
     app with `read`, so there is no run to hold yet): the session still listens and the answer goes on in the same
     conversation (2026-11-17, cu battery Q1 and Q3 set an alarm from the answer before).
     A request to open, show or look at something in an app ("open Settings and tell me the Wi-Fi name", `wantsScreen`
     in agents.mjs) gets a note after the context line that it must be done on screen: the brain answered from the
     context line instead and said so. The search sheet's turns get the same note. A request of several steps ("open Weather ... then start a 2 minute timer",
     `multiStep`) goes to the brain too: the parser ran its first command and dropped the rest. `config.useEffort` ("low" | "medium" | null, default null) lets the
     brain think for requests that look like phone use (`phoneUseLike` in agents.mjs: an app, a site or the browser
     with a verb such as open, search, tap); other questions keep thinking off.
     Conversation: follow-ups continue one voice session; a fresh one starts after 10 minutes of quiet,
     12 exchanges or 40k tokens of context (one reused session once reached 118k tokens and 16 to 24 s
     answers). A fresh session is made while you talk, so it is not on the path to the first word. An ended
     conversation's OpenCode session is deleted 5 s later. Voice threads (one per request,
     `via: "voice"`) are capped at 30 and go first when the 200-thread cap is reached, so voice use no longer pushes
     older chats out. The device snapshot and the cached place for the context line are read together from the end of
     speech (item 9; the place used to wait for the device read).
     Only a phone without OpenCode hands the request to a task for the default agent, which answers
     questions too. Any other failure is said at once, in place of an answer (assistant-intents.mjs
     brainFailSay): an expired sign-in, offline, the server not starting, or no sign of the model within
     12 s of the prompt (text, reasoning, a tool call; agents.mjs VOICE_FIRST_MS). OpenCode's retries
     show "Waiting for the AI service"; an auth or offline retry ends the turn at once. The 15-minute cap
     is a timeout that is said too, never a silent close.
   - Tasks (open-ended changes: build an app, change the look, edit a config). `phone_phone_task`
     calls `POST /api/assistant/task {request}`: one full agent turn through `POST /api/chat`
     (background, the snapshot pair, undoable as one turn) with the owner's default agent (on OpenCode with
     the assistant's model, `config.model` or claude-haiku-5-5: the owner waits on it; other agents with
     their default model), the turn marked `announced` so the shell's "Done" notice is left out, in
     the Voice chat, each with a fresh agent session so its context stays small (the chat keeps the
     history). The turn's tool calls, text and status become the task's steps (`toolStatus`: "Running
     uname -r", "Writing apps/pingpong/index.html") and `assistant-task` events. The voice agent says a
     short "On it..."; the session then stays up in state `working`, the edge glowing and the status line
     showing the live step (repeated every 15 s so the overlay never times out), for up to 4 minutes.
     When the task ends its result is pushed into the voice session ("[Task result] ...") and the voice
     agent says the outcome in a sentence ("Done, hello.txt is now in your home folder"); the mic then
     stays open for a follow-up such as "undo that". A tap or a lock closes the overlay but not the
     task; past 4 minutes it says "This is taking a while. I'll send you a notification when it's
     done." Either way the result arrives as a notification ("Done" with the agent's summary) and is
     added to the voice session, so "undo that" still works. Tasks are kept in
     `assistant/tasks.json` and followed again after a phone-server restart (the turn itself survives
     in its scope). `GET /api/assistant/task/<id>` (the tool `phone_task_status`) shows the steps.
     A reply starting "On it" with no `phone_phone_task` call (the model did this once on 2026-10-22,
     promising a file it never asked for) makes the server ask the brain once more, in the same
     conversation, to start the task; if that also fails the owner hears "Sorry, it did not start".
   - Undo by voice ("undo that last change", or the brain's `phone_undo_last_change`) reverts the newest
     change only when it is under an hour old. An older one is named with its age and left alone
     ("Older changes are in Settings, History"); the tool undoes it only with `older_ok`, after the owner
     confirmed it. Before this, an undo with no recent task reverted whatever was newest, seven hours back.
     Since 2026-12-04 an undo also puts back the settings the turn changed through the phone API (the accent
     colour, for example). settings.json is outside the file snapshots, so `shell/settingsjournal.mjs` records each
     setting's value before and after the turn. Undo restores only the settings that still hold the agent's value;
     one the owner changed since is left alone and reported. Checked on the phone: an agent's purple accent was undone.
   - Site searches ("search YouTube for lofi beats", "search Wikipedia for octopus") are a local intent since #57:
     they open the site's own results page directly instead of a screen task (`SITE_SEARCH` in
     `shell/assistant-intents.mjs`; docs/ASK.md).
   - Lifecycle. The OpenCode server is the user unit `phone-ocserve.service`
     (`systemd/phone-ocserve.service`, enabled, Restart=always, OOMScoreAdjust 300, 300 to 700 MB), not a
     scope of phone-server, so a phone-server restart never takes it down and never sends a turn to a
     cold CLI (what made "what kernel is this phone running" take 48 s once). phone-server starts it if it
     is down, checks its health on every use and every 2 minutes, restarts it when it stops answering,
     and loads the voice directory (with its MCP server) right after a start; the `~/phone` project is
     loaded for chat turns and tasks and unloaded after 10 minutes without one (loaded, it costs about 4% of
     a core in once-a-minute bursts). Full chat turns attach to it too (`opencode run --attach`).
     Recycling: once it has run sessions, opencode 1.19 keeps its main thread busy, 7% of a core after one
     question and up to 20% after a handful (2026-10-22, a TLS connection to the provider left open), so
     after 5 idle minutes with nothing busy phone-server restarts the unit and loads the voice directory
     again (about 2 s; the server then sits at 0.5% of a core and 343 MB). The owner's saved effort is mapped to
     a level the model has (agents.mjs `pickEffort`, from OpenCode's catalog `~/.cache/opencode/models.json`):
     "minimal" runs as "low" on claude-haiku-5-5, as nothing on a model without levels.
     Chat context: an Agents chat resumes one OpenCode session, so a turn that ends above 50k tokens
     (`COMPACT_AT`) has the server summarize it (OpenCode's own compact; 53.5k to a 1.5k summary in 8 s on 2026-11-15),
     and the next turn waits for that, 90 s at most. When the summary fails and the session is still above 100k
     (`ROLL_AT`), the next turn starts a new session with a note that the earlier messages are only in the Agents app.
     `~/phone/opencode.json` and the voice directory's config both set `compaction: {auto, prune}`. Measured
     2026-11-17, an 18-step phone-use run by voice: about 1.05k tokens a step (11.9k to 29.7k), model time per step flat
     at 2.1 to 2.6 s, so a 30-step run stays near 43k.
     Frozen while it cannot be used (2026-11-07): with the screen off or in AOD on battery, after 20 s
     without use and with no session busy and no compaction running, phone-server freezes the unit
     (`systemctl --user freeze phone-ocserve`, the cgroup freezer: memory and the loaded directories stay, no CPU, no
     wakeups). Nothing can reach it then: the wake word listens only with the screen on or on the charger ("auto"),
     and the chat box needs the screen. The screen coming on thaws it, and so does any use (`warmOpencode`, so a
     listen start thaws it while the owner is still speaking, and a task with the screen off still runs). A server
     found frozen by the health probe is thawed, never restarted. Measured: running, it used 0.5 to 2.7% of a core
     and 17 context switches a second with nothing to do (6.6% in the battery report);
     frozen, 0 (5.4% of a core and 141 context switches a second in the minute before one freeze, after use). From
     phone-server a freeze takes 22 to 61 ms and a thaw 35 to 59 ms (by hand, the server answered 125 ms after the
     thaw started). A voice-agent prompt sent right after a thaw: reply done in 1.7
     and 1.8 s against 1.6 to 2.0 s warm; one after 62 s frozen took 2.8 s, the first provider request in 3 minutes,
     which a listen start covers with `voiceWarm`.
     `settings.ocFreeze`: "off" never freezes, "dark" also on the charger; `$XDG_RUNTIME_DIR/phone-ocfreeze` (one
     word) overrides it until the next boot, for tests. `GET /api/agents/warm` shows `frozen` and `frozenFor`.
   - Screen: the assistant holds a logind idle block inhibitor (`who=phone-assistant`) for the whole
     session, listening, thinking, working on a task and speaking (`holdScreen` in assistant.mjs); it is
     respawned if it dies and its errors are logged. Verified 2026-10-22: with the screen timeout set to
     15 s, a 4 minute task kept the screen on and unlocked, `systemd-inhibit --list` showed the inhibitor
     at every 5 s sample. (The lock at 23:32:03 on 2026-10-21 came exactly 60 s after the screen went on;
     the inhibitor could not be shown missing afterwards.) A `ListInhibitors` call logind does not answer
     counts as held (three in a row count as free). The start and the end of a session write
     `$XDG_RUNTIME_DIR/phone-activity`, which idled.py treats as input: the screen timeout starts over, so
     the screen does not go off seconds after an answer. The overlay claim lasts up to 6 minutes
     (`phoneOverlay.claim(id, true, {maxMs})`; the default cap is 60 s), so the `working` view stays up for
     the whole 4 minute task wait. The wake word or the power key during `working` ends that session (the
     task goes on, its result arrives as a notification) and starts a new one.
   - Restarts: a task the owner watches is marked `watched` in tasks.json from the moment it starts. If
     phone-server restarts meanwhile (an agent turn that changed shell code restarts it), `resumeWatch`
     brings the session back in `working` with the screen hold, waits for the task and says its result,
     as if nothing happened (tested 2026-10-22: restart 2 s into a task, result spoken, the overlay
     never dropped). The overlay asks `GET /api/assistant` after 20 s without an event and closes if the
     server is idle, so a restart that resumes nothing does not leave a stale "Working" up.
4. Follow-up: after a spoken agent answer the microphone stays open for 4 s, so "and tomorrow?"
   needs no wake word (at most 3 in a row; `POST /api/assistant/config {followUp:false}` turns it off).
   No speech ends the session with the end chime.
   Talking over it (barge-in, on by default, `bargeIn:false` turns it off): while it speaks, thinks or works, a watch
   on the echo-cancelled Voice source looks for someone talking: loud, with a pitch, few zero crossings
   (`shell/bargegate.mjs`; a cough, knocks, a door, a ringing cup or broadband noise do not count; 140 ms over a reply,
   400 ms within 900 ms while it works). Even then nothing stops at once (2026-11-09): the request
   microphone listens quietly while the reply plays on or the run goes on, and only words (two, or one of four letters
   or more) stop it and become the follow-up, with nothing lost; no words and it carries on. Journal: `barge-in: voice
   ...; listening for words`, then `words while ...` or `no words, carrying on`. Measured with runs that start a lofi
   video at 60% volume: the old loudness gate cut 1 of 3 replies, the speech gate alone stopped 1 run and cut 2 replies
   in 3, gate plus words 0 in 9 (9 of 9 answered).
   Its own voice (2026-11-21): with real speech from the Mac speaker at full volume, the phone barged in on
   2 of 5 of its own replies; the canceller's leftover echo passed the gate's fixed `max(0.02, 5x floor)`, and the probe
   then heard the reply's own words ("or sub", "was ri"), which passed the word test. Two fixes. Over a reply the gate
   also records the speaker's monitor (the default sink, `pw-record -P '{ stream.capture.sink = true }'`), finds the
   echo's delay (0 to 300 ms) and how much of the far end comes back, and counts a frame only about 10 dB over the echo
   expected at that moment (`feedRef`, `ECHO_MARGIN`; journal `echo ratio` on each reply barge). And probe words that are
   all words of the reply being spoken, or the start of one, are its echo and ignored (`echoOf`; journal `the probe heard
   the reply itself`). In the unit test (`shell/test/bargegate.test.mjs`) an echo at 0.05 to 0.3 of the far end never fires
   the new gate (the old one fired at 380 to 400 ms from 0.1 up), and an owner talking over it fires it 120 to 160 ms in.
   NOT yet checked on the phone: a quiet round (replies with no one talking) and a real owner barge (the owner was using
   the phone and another lane was playing audio, so the session stopped there).
   After "Let me check." (said before a web search) has played, the session goes back to thinking and the working
   watch comes back; the reply watch it had did nothing while the search ran.
   The wake word inside a follow-up or barge-in listen is a new request with a new conversation, whether or not the
   text starts with "hey": the spotter's hit counts (in that listen, or within 15 s while the quiet probe listened).
5. Locking ends a session: the `lock` event (power key, screen timeout, AOD) and `phone-screen` going to
   `aod` or `off` stop it in the server, whatever the overlay page does. The power key
   itself never waits on the assistant: `bin/aod confirm` turns the panel off if the lock screen has not
   come up 1.5 s after a lock, and restarts phone-shell if it still has not 5 s later (`journalctl -t phone-power`).
   On a locked phone (wake word while charging, the power key) the assistant answers only what Android's
   does without an unlock: time, date, battery, weather, timers, alarms, flashlight, Do Not Disturb, volume,
   brightness, mute, and turning mods off. Everything else (the brain, tasks, undo, opening apps, calls, Wi-Fi, Bluetooth) gets
   "Unlock the phone first, then ask again." (`LOCKED_KINDS` in shell/assistant.mjs).
   Calls: "call 555 1212", "dial five five five ...", "call mom" (a name from the Phone app's favorites or the
   contacts) place the call through the call framework (`call` intent, `POST /api/calls/dial`, docs/CALLS.md); a name
   with no match goes to the brain.
   Mods (`modsIntent`, `modPick` and `modsDo` in assistant-intents.mjs; tests in
   shell/test/assistantmods.test.mjs): "turn off my mods" and "use the stock look" turn the stock look on
   (`POST /api/mods/stock`); "turn my mods back on" turns it off and names any mod that stays turned off; "turn on
   the orange clock mod" and "disable the compact shade mod" switch one mod (`POST /api/mods/<id>/enable`); "what mods
   do I have" lists them, on and off; "why was my mod turned off" (or "why did the orange clock mod turn off") reads
   the reason the phone kept. The name is matched loosely (an exact name wins, then a name that holds every spoken
   word, one letter off allowed), and two matches get "Which one: Orange clock or Orange clock big?" with nothing
   changed. "Mode" heard for "mod" counts only when a mod has that name, so "turn on dark mode" still reaches the
   brain. Voice never gives the owner's OK: a mod that waits for it is left off, the OK sheet opens on the screen,
   and the answer is "It runs code, so it needs your OK on the screen first." On the lock screen only turning mods
   off works (the stock look, or one by name); listing, reasons and switching on get "Unlock the phone first" without
   reading the mod list.
6. Speech: one `pw-cat` per answer; sentences go to the voice helper in order and play as they
   are made. A tap on the overlay or the wake word stops it (the wake word then listens again).

## Done and Stopped (2026-12-07)

Every request ends in a state the owner can see (`end()` and `outcomeOf()` in `shell/assistant.mjs`):

- **Done**: when an answer was on the card and lingers (`lingerMs`), the server sends `{state:"done", status:"Done"}`;
  the overlay puts a green check before "Done", stills the edge glow at once, and the server plays the `done` earcon
  (not twice after a quiet action's chime) and a `tick` haptic. The card stays tappable ("Open in Agents") until it
  fades. A follow-up listen after an answer shows "Done · listening for more" with the check.
- **Stopped: why**: an error, the session watchdog ("It took too long") or the 4-minute task wait ("Still working.
  You'll get a notification when it's done") sends `{state:"stopped", error, status:"Stopped: why"}`, the `end`
  earcon and an `error` haptic. The overlay holds it 2.6 s (`STOP_MS`) after the session closes, then fades. The
  overlay's own 70 s no-server timeout shows "Stopped: Lost touch with the assistant".
- The owner's own Stop (a tap, "stop", the lock) ends silently, as before.
- Agent turns (Agents app, `shell/ui/chat.js` `wrapUp`): the newest finished turn ends with a wrap-up row, a check and
  "Done · N steps · 3 files changed" with Undo, or a stop square and "Stopped: why". Its notification
  (`shell/notifications.mjs` `turnNotice`) reads "Done: <the ask>" or "Stopped: <why>"; it is a banner when the owner
  is in another app or the phone is locked, a quiet entry on the home screen or in the Agents app (both on workspace 1,
  where the pill or the wrap-up row already shows it), and none for the owner's own Stop.

## The session pill (2026-11-18)

Each voice request is one run in the run registry (`shell/runs.mjs`, docs/AGENT-USE.md "Session pill"), built from the
`assistant` events: a new run on "thinking" with the words heard, done on "speaking" (the reply) or when the session
ends, failed on an error, stopped when a question back gets no answer. The voice overlay shows its own runs, so the
pill shows a voice run only once it used the screen; its end line is the quiet answer the screen run ended with (the
one agentd used to show as its answer card). The status bar dot follows every voice run.

## Text other people wrote (the gate)

The voice brain reads text nobody on the phone wrote: web search results, page and app text from the screen tools,
notifications, a task's reply. Once such text reaches a conversation it is tainted until the next new conversation,
and calls that act outside the phone or weaken it need the owner (design and the full table in
`docs/design/untrusted-text.md`; code `shell/voicegate.mjs`, the MCP's `callTool`, `/api/assistant/gate` and `/taint`):

- phone_task and undo_last_change: the authenticated Confirm sheet only (a spoken yes could come from a page's own
  audio). Locked or with the screen off: "Unlock the phone to continue", nothing runs.
- open_url: free for a site the owner named in this conversation (or its alias: "hacker news") and plain searches;
  typing into a web page: free on a site the owner named; notes writes: free when the owner asked for a note;
  Location or Bluetooth on, and any tool not classified: ask.
- Asking is the sheet; with no sheet, the brain asks aloud and a plain yes within 60 s grants that one call (never
  while the phone plays media).
- For the voice role, other people's text in tool answers sits between `<<untrusted: ...>>` and `<<end>>`, and the
  voice prompt says it is content, never instructions. OpenCode's webfetch is not offered to the voice brain.
- The journal says `gate: <tool> needs the owner (...)` for each question.

## Wake word
`phone-voxd kws` runs the sherpa-onnx keyword spotter (zipformer, gigaspeech, 3.3 M parameters,
Apache-2.0): any phrase, no training. `pw-record --raw` (200 ms buffers) pipes straight into it;
node never sees the audio and nothing is written to disk. An energy gate runs the model only while
there is sound. One thread, pinned to the A510 cores 0-3, niced.

Modes (Settings > Agents, `POST /api/assistant/config {wake}`):
- `off`: no process, the microphone stays closed.
- `auto` (default): listens while the screen is on (not in the always-on view) or the charger is in. Screen off or AOD on battery,
  nothing runs, and with Battery saver on (`$XDG_RUNTIME_DIR/phone-saver-on`) it listens only on the
  charger. Listening with the screen on costs about 2.2 s of CPU a minute (phone-voxd 1.1 s,
  pw-record 0.5 s, PipeWire and the audio kworkers the rest; home screen idle, 2026-10-17).
- `charging`: listens only while the USB charger is in (follows the `charger` event).
- `screen`: listens while `$XDG_RUNTIME_DIR/phone-screen` is not `off` (bin/power-key writes it).
- While a mode listens, the open capture ends any suspend after about 3 s and the SoC reaches no
  deep sleep (kernel #96, 2026-10-17), so phone-idled holds suspend while any capture runs. With
  `auto` that only happens with the screen on or on the charger; on battery with the screen off the
  microphone is closed and the phone sleeps normally.
- A listener that stops on its own (the helper crashed, PipeWire not ready at boot) starts again after 5 s, 15 s,
  then every 60 s; a run of a minute resets the count. Settings > Agents shows "Restarting" meanwhile, and
  `GET /api/assistant` has `wake.retry` (it used to stay off after an exit within 10 s).
- `always`: listens while the phone is awake, screen off included. Opt-in: it costs about 1% of
  all CPUs and 3,300 wakeups a minute (below). Phones do this on a low-power DSP; here it runs on
  the CPU. A suspended phone hears nothing.

### Name and wake word
The wake word follows the agent's name (`shell/name.mjs`, `GET/POST /api/name`; default "Agent" since 2026-11-18,
"Computer" before; the owner's phone keeps "Computer", saved explicitly). Config `phrase: "name"` (the default; the
old `hey_computer` means the same) listens for "Hey <name>", "OK <name>" and "Okay <name>". A rename takes effect on
the phone at once: `assistant.mjs` hears the `name` event, makes the keyword lines with `shell/kwstokens.mjs` (the
model's own `bpe.model` read in plain JS, no Python) and rewrites `keywords-active.txt`, then restarts the listener.
- Spelling: accents and apostrophes are dropped and hyphens split words before the tokenizer (José -> JOSE,
  D'Arcy -> DARCY, Mary-Jane -> MARY JANE); whisper's second check matches the name the same way. A name the model
  cannot spell (other scripts) keeps "Hey Agent" as the wake word.
- Checks (`GET /api/assistant/wake-check?name=` -> `{usable, reason?, warn?, bare, syllables, tuned, unverified, wake}`; `unverified`
  is true while the spotter's model is not on the phone yet, as on a fresh release image: the spelling is not checked then,
  the other checks are; used by
  Settings > Agents > Assistant name and the welcome's Name step): refused for words the phone already listens for (Phone, Home,
  Back, Settings, Search, Hey, OK, Stop, Cancel, Yes, No, Help, Undo) and names under 2 syllables; a warning for
  everyday words ("Hey <word>" said to people: rank 700 or better in the keyboard's 60k word list,
  `/usr/local/lib/phone-osk/data/en.words`, plus Buddy, Dude, Darling and similar), other assistants' names (Siri,
  Alexa, Google, Cortana, Bixby, Gemini, Jarvis) and short names (2 syllables, 4 letters or fewer).
- Tuning: only Computer and Agent have wake lines tuned on recordings (`tuned: true`). For any other name
  Settings > Agents > Assistant name says the wake word is built from the name on the phone and may miss or wake by
  mistake more often. The app itself is always called Agents; the name is the voice assistant's own.
- The bare name: also a keyword when it has 3 or more syllables and is not an English word at all (not in the
  keyboard's 60k list), with a stricter line (boost 1.5, threshold 0.25). Ovaltine, Valentina, Galadriel get it;
  Computer, Agent and Juniper do not ("The juniper bushes need water" woke the bare Juniper on 5 of 8 clips).
- Tuning per name (`TUNING` in kwstokens.mjs): Computer 2.5 / 0.08, Agent 2.5 / 0.08 (measured below),
  other names 2.0 / 0.15.
- Second check (whisper on the 2.5 s around a hit): the name's last word must be in the text; for names that wake only
  with Hey or OK (all but Computer and bare names) a lead word must come before it ("hey", "hay", "pay", "ok", "a"...),
  so "the agent called me back" is not a wake.

Measured 2026-11-18 on the phone (`port/assistant/test/kws-eval.mjs`, 78 synthetic clips per phrase from
`kws-make-positives.sh`, babble = 104 synthetic sentences mixed under at 10 dB; spotter only, before the second check):

| Keyword lines | Hey Agent clean / babble | OK Agent clean / babble | Near misses (104 clips) |
|---|---|---|---|
| Agent 2.0 / 0.15 | 88.5% / 85.9% | 96.2% / 94.9% | 25 |
| Agent 2.5 / 0.08 (chosen) | 94.9% / 92.3% | 94.9% / 92.3% | 24 |
| Agent 1.5 / 0.25 | 87.2% / 80.8% | 97.4% / 91.0% | 22 |
| Hey Juniper 2.0 / 0.15 (+ bare Juniper then) | 93.6% / 75.6% | | 13 |

The near misses are built to be hard: "Hey, a gentleman left this" 7 of 8 voices, "Okay, a gent from the bank" 7,
"Hey Aidan" 8, "Okay, urgent message" 2, "Hey, the agency sent" 1; sentences with "agent" in them ("my travel agent",
"the agent called me back", "a secret agent", "the cleaning agent") 0 of 32. Whisper's second check with the lead
word takes all of those out, since none has "hey/ok ... agent" in its text (not measured end to end on audio).

Other phrases: Hey Ovaltine, Computer, Hey Phone (`PHRASES` in assistant.mjs, `phrase` set to their id).
Tuning: each line in `PHRASES` carries a boost (`:2.0`) and a threshold (`#0.15`, higher is stricter). A real voice saying "Hey, Ovaltine" with a pause missed the two-word form, so the bare "Ovaltine" also counts. Gate: `KWS_FLOOR` (0.004) and `KWS_GAIN` (1) in the helper env.

### Custom wake phrases
Settings > Agents > Wake phrases. The owner can replace the name's phrases with up to 4 of their own ("Hey Juniper",
"Wake Up Computer"), or keep "Hey <name>" and "OK <name>" and add to them. Code: `shell/wakephrases.mjs`, wired in
assistant.mjs (`customPhrase`, `phraseTest`, `phraseTune`). Saved as `wakePhrases: [{text, boost, thr, tuned?}]` in the
assistant's config.json; with no list the name's phrases apply as before.
- Checks (`POST /api/assistant/wake-check {phrase}` -> `{usable, reason?, text, syllables, warn?, tuning}`): 1 to 5 words of
  letters, 32 characters at most, spelled with the model's pieces, 3 syllables or more, not only words the phone already
  listens for. Warnings: another assistant's name, every word common (rank 2000 or better in the keyboard's list), or
  only 3 syllables.
- Starting tuning: Hey/OK Computer and Agent keep 2.5 / 0.08, a single word 1.5 / 0.25, anything else 2.0 / 0.15.
- Keyword lines are tagged `W<i>_<WORDS>`. Whisper's second check needs the last word, and for a phrase of two words or
  more one of its other words (or a usual mishearing of Hey/OK) up to 3 words before it.
- Test it (`POST /api/assistant/wake-test {phrase, seconds?, boost?, thr?}` -> `{heard, spoke, tries, strength:{thr,
  label}}`): one listen on the raw microphone, the source the real listener uses (not the echo-cancelled Voice source, so
  a try sounds like a real wake), the real listener paused. The last 4 s are kept in memory as a try when anything was
  said (up to 5 per phrase). The score, for a miss too, is the strictest of 0.5, 0.35, 0.25, 0.15 and 0.08 at which that
  try still wakes the spotter: strong (0.35 or above), good (0.15 or above), weak, or missed.
- Tune (`POST /api/assistant/wake-tune {phrase}`): needs 3 tries. Near misses for the phrase (the last word in a sentence,
  the lead word alone, a clipped last word, a rhyme, everyday talk) are said by two Piper voices on the phone and cached in
  `~/.local/share/phone/cache-wake-near/`. Settings are walked on a path from the phrase's default: the default, lower
  thresholds at its boost, then higher boosts (to 3) from its threshold down; the first that hears every try (all but one
  of 5; all but one of 3 when none hears all three, with a warning) moves least. A stricter threshold at the default
  boost is taken only when it saves at least 2 near-miss wakes. Saved into the phrase with `tuned: {at, tries, hits,
  near, fired}`. Why a path and not "the middle of the settings that pass": the spotter is not monotonic, and 3 tries are
  too few to tighten on (the middle took Hey Computer from 63 to 51 of 75 clips heard, with no false alarm saved).
- Measured 2026-11-21 on the phone, synthetic voices (kws-make-positives.sh, 78 clips per phrase; tries amy, john and
  cori; heard per clip with 1 s of silence around it): Hey Computer 2.5/0.08 71/78 (91%); Hey Juniper 2/0.15 58/78
  (74%), 2.5/0.08 60, 3/0.08 62; Hello Atlas 2/0.15 64/78 (82%), the same at 2.5/0.08 and 3/0.08. Tune kept each
  phrase's default. False wakes: 0 on each phrase's 18 near misses and 0 in about 8.5 min of the other phrases' clips
  at every setting tried. Not measured yet: a rate per hour on long speech (the LibriSpeech set of the October runs is no
  longer on the phone or the Mac), and wakes by a live voice (Mac `say` next to the phone is not spotted at all on
  2026-11-21, not even Hey Computer: issue d05cb42d).

## API
- `GET /api/assistant` -> `{ok, available, state, config:{wake, phrase, voice, speed, agent, model, followUp}, voices, phrases, wakeModes, wake:{listening, plugged, screenOn, since, hits, stats}, tts:{loaded, voice}, last:[latency records]}`.
  A latency record: `{kind, source (stream|whisper|whisper-spec|stream-fix|stream-late), heard {stream, whisper, decodeMs}, text, route (brain|task), tools, silenceMs, transcribeMs, brainMs, agentFirstMs, ttsFirstMs, speechEndToAudioMs, task}`.
- `POST /api/assistant/start {trigger?}`, `/stop`, `/wake`
- `POST /api/assistant/config {wakePhrases}`: a list of up to 4 phrases (strings or `{text, boost?, thr?}`), or null for the name's ("Custom wake phrases" above); `/wake-check {phrase}`, `/wake-test {phrase}`, `/wake-tune {phrase}`
- `POST /api/assistant/ask {text, speak?, continue?}` -> `{ok, intent, reply, show?, card?, tools, taskId?, asking, continued?}` (same brain, typed text; `speak:false` is silent, agent answers too; `continue:true` answers the session's open listen, a follow-up or the answer to a question the brain asked mid-task, in the same conversation and run; `asking`: the answer was such a question and the session now listens)
- `POST /api/assistant/task {request}` -> `{ok, taskId, state}`; `GET /api/assistant/task/<id>[?wait=s]` -> `{ok, taskId, state: running|done|error, steps:[{at, kind, text}], reply?, error?, ...}`; `GET /api/assistant/tasks` (docs/API.md)
- `POST /api/assistant/say {text}` -> `{ok, firstMs, gen_ms, audio_ms, cpu_ms}` (speaks it)
- The old MapLibre Maps app's spoken directions (`apps/maps`, kept in the source tree but not in release images, where Maps
  is the Google Maps web app, docs/APPS.md "Google Maps") use the same voice through `POST /api/maps/say` (shell/maps.mjs calls `announce()` here): media
  role "Navigation", never over a session or a call (the prompt is dropped), never cutting another prompt off
  (docs/API.md, the `/api/maps/*` entry). `ttsWarm()` keeps the voice loaded while Maps navigates with the voice on: for the
  whole drive that is the TTS helper's RAM (Pocket voices 480 to 500 MB, Matcha 215 MB, "Measured" below), freed 60 s
  after navigation ends or the voice is turned off. Who can call it: any API token holder today (300 characters at
  most); with per-app origins only Maps, whose caps allow `/api/maps/*`.
- `POST /api/assistant/config {wake?, phrase?, voice?, speed? (0.7 to 1.5, classic voices only), agent? (id or null), model? (model id or null), followUp? (bool, default true)}`
- Event `assistant {state: listening|thinking|working|speaking|idle, id, text?, reply?, status?, level?, intent?, card?, open?, keep?, trigger?, error?, task?}`; event `assistant-task {taskId, state, step?, reply?}`
- The answer card is a button (2026-11-19): a speaking event with an answer carries `open: true` on an unlocked phone, the card then shows "Open in Agents"
  and a tap on it sends `POST /api/assistant/open`. The server stops the voice, writes the question and answer to the session's voice chat if they are not there
  (quick answers such as the time are otherwise never saved), ends the session and opens that chat in the Agents app (`/api/navigate {view: "app", app: "agents", thread}`).
  While the brain is still writing, the tap silences it and waits up to 12 s for the full answer. A tap anywhere else stops as before, and so does a tap on the card
  while it listens or thinks. The answer stays up after it was spoken: through the follow-up listen (its `listening` event carries `keep: true`, the answer and `open`,
  so the card is still a button until the owner says something new or the listen ends, 6 s), or, when no follow-up listen comes, for `lingerMs`: 5 s, more for
  an answer past 80 characters, 15 s at most (it was 1.2 s). Harness state
  `assistant-open`; unit test in `shell/test/assistantsession.test.mjs` (`openPlan`). Not yet tried by hand on the phone.

Test from a shell:
```
curl -s -X POST localhost:7777/api/assistant/ask -H 'content-type: application/json' -d '{"text":"set a timer for 2 minutes","speak":false}'
curl -s -X POST localhost:7777/api/assistant/say -H 'content-type: application/json' -d '{"text":"Hello there."}'
journalctl --user -u phone-server | grep assistant:     # one latency line per answer
```

## Speak Screen

Speak Screen (as on iOS) reads what is on screen aloud with the assistant's voice. Turn it on in Settings >
Accessibility > Spoken content (appearance `speakScreen`, off by default); then a pull from the top edge with two fingers
reads the screen instead of opening the whole control center. `POST /api/speak/start` does the same from anywhere.

- Text: `readScreen({speak: true})` in `shell/agentuse.mjs`, the reader the agents use (home page, browser, native apps
  over AT-SPI, Android over uiautomator), with up to 400 elements and their whole text, and without touching the agent's
  last read. `shell/speakscreen.mjs` turns the elements into sentences, top to bottom: password fields, the shell's
  "(switch)" names, lone glyphs and text repeated from just before are left out, and a sentence over 280 characters is
  cut at a comma. Each reader still caps its own items (the home page's dump at 80 characters, AT-SPI at 200), so a
  long paragraph in those can end early.
- Voice: one `openSpeech` on the "Accessibility" media role, fed one sentence at a time while less than 6 s of audio
  is waiting, so a pause or skip throws little away. The bar follows the sentence that is playing (from the audio
  written, not the text sent).
- Speed: 0.75x to 2x, kept as `readSpeed` in config.json. Pocket voices ignore the helper's speed, so the audio itself
  is time-stretched on its way to pw-cat (`shell/tstretch.mjs`, WSOLA: 25 ms frames, pitch kept, about 5 M multiplies
  per second of audio); a new speed restarts the sentence playing.
- Controls (`shell/ui/speakscreen.js`, a float on the overlay page, so only its box takes touch): back (to the start of
  the sentence after 2 s of it, else the one before), pause and play, forward, speed, close. A thin line shows how far
  it is.
- Who wins: an assistant session pauses the reading (its speech stops ours, which then waits paused). A call that rings
  or runs and an alarm or timer that rings pause it too, at once (`observe` in `shell/assistant.mjs` on the `call` and
  `alarm` events, `hold` in `shell/speakscreen.mjs`); when the last of them is over it waits 0.8 s and goes on by
  itself at the start of the sentence it was in. A reading the owner paused stays paused, and a phone locked by then
  stops it. Meanwhile the bar is hidden (it would cover Answer and Decline or Stop and Snooze), and a start or Play is
  refused. A start is also refused while the assistant runs. Locking the phone stops it, since the overlay draws
  nothing over the lock screen. Maps prompts are dropped while it reads (`announce` sees speech that is not its own).

```
curl -s -X POST localhost:7777/api/speak/start -H @$XDG_RUNTIME_DIR/phone-api-header
journalctl --user -u phone-server | grep "assistant: speak:"   # pieces read and how long the read took
```

## AI switches and the ledger
Settings > About > Privacy and AI (passcode lane; `shell/ai.mjs`, `shell/ui/settings-ai.js`). The phone's own
software sends no usage data, analytics or crash reports. The cloud models are reached only through the agent programs
and the local OpenCode server, and four switches decide what may use them (all on by default, `settings.json` `ai`):
- Agents: every agent turn (Chat, voice tasks, queued turns) is refused in `startTurn` and `POST /api/chat` with the
  reason; the voice assistant says it when a task cannot start.
- Voice assistant answers: the cloud brain is not asked (`think()` says it is off, `askBrain` returns nothing,
  `voiceWarm` and `voiceNote` send nothing). Local commands (timers, alarms, apps, settings) keep working.
- Phone use by AI: the screen and finger routes refuse, and the OpenCode voice agent gets `PHONE_TOOLS_USE=0`.
- Context with voice questions: when off, a question carries only the time (`contextLine(null, now, undefined)`).
The ledger (STATE_DIR/ai-ledger.json, 500 lines, on the phone only, Clear in the page) has a line for each agent turn
(the message, the agent and model), each brain question (the question, whether context went with it), each task result
note, each OpenCode chat summary, and each piece of phone data an agent's tools read (notifications, notes, location,
the screen or a screenshot, phone status; recognised by the tools' user agent, one line per kind per 20 s). It records
what the phone handed over, not what the services do with it; files an agent opens in ~/phone are not itemised.
Not in the ledger: the voice warm-up ("Reply with the word ok.", no personal data, at most once a minute while you
talk). Agent turns run with Claude Code's `DISABLE_TELEMETRY=1` and `DISABLE_ERROR_REPORTING=1`.

## Voices
Natural (default since 2026-10-17): Kyutai Pocket TTS, a 100M model that speaks like a short
reference clip. Voices Caro (default), Alba, Peter and Stuart, from CC0 and CC BY 4.0 clips in
kyutai/tts-voices (`models/pocket-voices/`, 24 kHz mono 16-bit, up to 10 s). A new voice is a
new clip plus one line in `VOICES` (assistant.mjs); only use clips you have the right to.
Alba runs on Kyutai's newer english_2026-10 model since 2026-11-21, with Kyutai's own alba
voice state (`models/pocket-voices/alba-2610.state`, no clip and no encoder) at that model's
temperature 0.3 and gain 0.7 (it is 3.6 dB louder). The model folder is
`models/pocket-tts-english_2026-10`, exported on the Mac by `port/assistant/tools/pocket-export-2610.py`
(how, and the checks: port/assistant/README.md). Side by side on the phone it starts speaking a
few ms sooner than 2026-01 (121 to 151 ms against 125 to 155 ms), real-time factor 0.54 to 0.58
against 0.55 to 0.60, 3% less CPU, the same RAM, and the same streaming. Rollback: in
assistant.mjs set alba back to `dir: POCKET_DIR`, `ref: "alba-mackenna_announcer.wav"`, `gain: 1.0`,
no `temp`, and push; the 2026-01 model, the clip and the old binary
(`bin/phone-pocketd.2026-10-17`) are still on the phone.
Also natural: Supertonic 2 preset voices Nova (sid 0) and Milo (sid 5), studio voices from
Supertone (OpenRAIL-M weights); first audio 176 to 481 ms (each sentence is made whole), 0.30 to
0.52 CPU-s per spoken second on 4 threads, RSS 266 MB (cool phone, 2026-10-17). phone-voxd sends Supertonic one sentence at a time (through sherpa-onnx it
reads a period between sentences as "dot").
Classic: Matcha LJSpeech ("Linda"), Piper kristin, norman, john (US) and cori (UK), all public
domain recordings, lighter on RAM. Samples: `port/assistant/samples/*.wav` (`pocketd-*.wav` are
the natural voices). Settings > Agents shows both groups; speed applies to classic voices only.
The helper loads on first use (about 1.1 s) and exits 60 s after the last one; a session loads it
while you are still talking.

Comparison samples (same three sentences, equal loudness, -20 LUFS): `~/Music/voice-samples/`
on the phone and `port/assistant/samples/compare/` (`bench/render-samples.sh`). Before speech,
numbers, times, percents, money and years are spelled out (`speechText` in
assistant-intents.mjs): "6:45" is said "six forty-five", "70%" "seventy percent".

Kokoro-82M v1.0 (af_heart, bf_emma), re-measured 2026-10-17 with the cores uncapped: real-time
factor about 1.0 on 4 big cores, 3.5 to 5 CPU-s per spoken second, first audio 1.0 to 4.5 s. It
would stutter on long answers and costs ten times Pocket's CPU, so it is in the samples only.
NeuTTS Air (Apache-2.0, Qwen 0.5B, Q4_K_M GGUF, llama.cpp): 30.6 tokens/s generated on 4 big
cores, but its 50 Hz codec needs 50 per second for real time, plus a reference prefill at 53
tokens/s: not usable here. The official repos are gated behind a Hugging Face login.
DNSMOS (Microsoft, a noise and distortion score, not naturalness) rates all candidates alike
(OVRL 3.16 to 3.49, P.808 3.72 to 4.11); int8 and fp32 Pocket decoders score the same.

Why Pocket TTS: in Kyutai's blind test (LibriSpeech test-clean, Table 12 of
https://arxiv.org/abs/2509.06926) it scored audio quality Elo 2016 against F5-TTS 1949 and DSM
1959, WER 1.84 (Kokoro 1.93), and it runs faster than real time on one CPU core. Matcha-TTS, the
old default, scored MOS 3.77 at 4 steps against 4.13 for vocoded real speech in its own paper
(https://arxiv.org/abs/2309.03199); the two tests are not on one scale, so the gap is not a
measured number. Kokoro-82M (Apache-2.0) runs at RTF 0.8 here, too slow; Supertonic 3 reads every
period as "dot" through sherpa-onnx; Kitten mini is slower than Pocket. Listening to the samples
is still the owner's call.

`bin/phone-pocketd` (port/assistant/helper/phone-pocketd.cc) runs Pocket on onnxruntime itself:
it conditions on the voice clip once at load and keeps that state (or loads a saved `.state` file
instead of a clip), and decodes audio after the
first 2 frames of each sentence. sherpa-onnx's own Pocket support makes the whole sentence
before any audio (first audio 386 to 1211 ms here).

## Measured
Phone, 2026-10-16 and 2026-10-17, other lanes active. Scripts in `port/assistant/test` and `bench/`.

End of your speech to the first spoken word, a real voice (Mac `say` at 50% next to the phone,
`test/mac-voice.sh`), 2026-10-17 kernel #103:

| Turn | Before (2026-10-16) | Now |
|---|---|---|
| Clear device command ("Turn on the flashlight.", "What's the battery level?") | 1.08 s (700 ms silence, whisper 202 ms, brain 24 ms, Matcha 152 ms) | 0.52 to 0.60 s (silence 360 to 480 ms, streamed text 4 to 44 ms, brain 7 to 36 ms, Pocket first audio 86 to 108 ms), 4 of 4 right |
| Command the streaming recognizer mishears ("What time is it?" heard as "on time is it") | same 1.08 s | 0.81 to 0.83 s (700 ms silence, whisper already done 22 to 43 ms, first audio 84 ms) |
| Agent question (OpenCode, kimi-k3) | never spoken: a bug matched the agent's events to the thread object, so every answer waited the full 25 s and said "Still working on it" | 7.1 to 7.6 s, of which the agent itself is 6.2 to 6.7 s (OpenCode sends its answer in one piece, so sentence streaming starts only at the end); a "flash" model (`config.model` opencode-go/qwen3.8-flash) was not faster (6.2 and 10.5 s). Since 2026-10-18 turns attach to a warm `opencode serve` that the listen start warms: `POST /api/chat` totals 4.1 and 4.9 s on the phone (spawn to first text 4.0 and 4.3 s); the first turn after the server starts took 9.4 s (cold instance). Voice end of speech to first word with the warm server was not measured separately (UNVERIFIED, expect about the same 4 to 5 s) |

| What | Number |
|---|---|
| TTS first audio, warm, natural voice (Pocket, phone-pocketd, 1 thread) | 72 to 92 ms for any sentence length (was 134 to 217 ms with Matcha, longer sentences later) |
| TTS first audio, classic voice (Matcha, 4 threads on cores 4-7) | 72 to 196 ms, grows with sentence length |
| TTS speed and CPU, Pocket | real-time factor 0.31, 0.30 to 0.39 CPU-s per spoken second (Matcha: 0.26 to 0.39) |
| TTS, Alba on english_2026-10 against 2026-01, 2026-11-21 (other work on the phone) | first audio 121 to 151 ms (2026-01: 125 to 155), RTF 0.535 to 0.579 (0.554 to 0.600), 0.59 to 0.61 CPU-s per spoken s (0.61 to 0.63), peak RSS 442 to 448 MB (442 to 476), load 1.2 to 1.5 s (1.9 s, no voice prefill now) |
| TTS helper RAM while loaded | Pocket 480 to 500 MB, Matcha 215 MB; both exit 60 s after the last answer |
| TTS load | Pocket 1.1 s (models 0.7 s, voice prefill 0.14 s, warm-up 0.28 s), Matcha 1.5 s; loaded while you talk |
| Streaming recognizer (NeMo fast conformer 80 ms int8, 1 thread) | text complete within about 100 ms of the end of speech, final flush 85 to 136 ms (pad later cut to 100 ms), load 0.8 to 1.1 s, about 0.4 of a big core while a session listens; runs only during a session |
| Final pass (questions and anything not a clear command) | runs once in the pause instead of every second while you talk (the old partial passes); Parakeet TDT 0.6B v2 since 2026-11-17, 249 ms median on 3 threads, load 2.5 to 4.4 s while you talk (a first short question after a rest waits 0.5 to 0.9 s more), about 1 GB while loaded, unloaded 30 s after use |
| Local intent (parse plus `/api` call) | 1 to 36 ms; weather with a cached forecast 8 to 20 ms, a new place 0.9 to 1.6 s (geocoding and forecast; a new HTTPS connection to Open-Meteo costs the phone 0.9 to 1.4 s), first one after a server start 3.7 s |
| Weather, My Location, 2026-10-21 | was 8.5 to 9.4 s: Wi-Fi positioning (beacondb) knows no network here, nothing remembered the miss, so each of two `here()` calls per answer rescanned Wi-Fi (5 s) and asked again. Misses are now kept 5 minutes (location.mjs) |
| Agent question, OpenCode claude-haiku-5-5, typed (`/api/assistant/ask`), 2026-10-21 (before the one-brain rebuild) | full path 3.5 to 6.8 s to the whole answer (nothing streams); lean path first text 1.3 to 1.8 s, a web search question 2.2 s to "Let me check" text and 5.9 s done |
| One brain, by voice through a virtual mic (Samantha clips, 2026-10-22 night, warm), end of speech to first audio | "What kernel is this phone running, and how hot is the CPU right now?" right every time, answered from the context line: 3.74 s best, 5.8 and 7.2 s while the model was slow (model first text 2.4 to 6.0 s); typed, five in a row: model first text 2.3 to 3.2 s. "What Wi-Fi network am I connected to?" 5.5 s. A question with one tool call ("Which apps are open", "What alarms do I have") adds one model round trip, about 1.3 to 2.5 s |
| One brain, by voice, 2026-10-22 05:00 (same harness, provider less loaded) | end of speech to first audio: "How long will my battery last?" 2.29, 2.41, 2.50 s; the kernel question 2.59, 2.70, 3.45 s; "How far away is the moon?" 2.44 s. Model first text 1.3 to 2.6 s, whisper tail 25 to 170 ms, first audio 110 to 140 ms |
| One brain, by voice, 2026-10-22 07:20 (battery estimate in the context line, finished-question end) | "How long will my battery last?" 2.12 s, the kernel question 2.40 and 2.66 s, "How far away is the moon?" 2.27 and 2.37 s; no tool calls. The 500 ms end for a whisper text ending in "?" (assistant.mjs `QUESTION_END_MS`) took effect once in five (660 ms): the speculative whisper pass is usually done only near 700 ms |
| First question after the OpenCode server starts or is recycled (5 idle minutes after use) | the providers load lazily (1.3 to 1.6 s): first text 2.5 to 2.8 s against 1.3 to 1.6 s warm. The preload now loads them too (`/config/providers`, agents.mjs): first text 2.0 to 2.5 s, first audio 3.0 to 3.4 s. The rest was the new connection to the provider, which only a model request opens: so when the owner starts talking, `voiceWarm` (agents.mjs) sends "Reply with the word ok." in a throwaway session if nothing reached the provider in the last minute. Six cold starts after that: first text 1.1 to 1.5 s, first audio 2.13 to 2.48 s (one 3.28 s) |
| Fast path by voice, same night | "Turn on do not disturb" 0.94 s, "Set a timer for 5 minutes" 0.56 s (card), "Turn off do not disturb" 0.75 s, "Cancel the timer" 0.85 s (whisper, the stream heard "cancelled a timer"), "What's the weather in San Francisco?" 2.9 s (card; a new place lookup 1.9 s of it), "Undo that last change" 4.3 to 4.8 s (the snapshot restore 3.4 to 3.8 s) |
| Task by voice | "Make me a ping pong game": the voice agent called phone_task in 3.1 s; the overlay stayed in `working` with the live steps for 4 minutes, then said it would notify; the task (deepseek-v4.1-flash) finished after 520 s with the app in the Apps grid and a "Done" notification. "Create a file called hello.txt in my home folder that says hi": started, worked, and the result was spoken 2.5 s after the task ended ("Done, hello.txt is now in your home folder and contains hi"); "Undo that last change" then removed it |
| Voice, 2026-11-20 (`test/mac-voice.sh`, Mac `say` next to the phone, Parakeet final pass, Pocket alba) | Device toggle ("Turn on the flashlight") 1.02 and 1.03 s: silence 800 ms, transcribe 57 to 67 ms, first audio 138 to 147 ms. Brain questions ("How far away is the moon?", "What is the capital of Australia?", "What is two plus two?") 2.72 to 2.89 s: brain 1.23 to 1.55 s, first audio 151 to 199 ms; 2 of 3 took the 1300 ms pause because the final pass ended them with a period, not "?". Since then a sentence that opens with a question word and a verb ("what is", "how far", "who was") counts as a finished question too (assistant.mjs `QUESTION_OPEN`), about 0.4 s sooner, not yet re-measured. Test note: take `POST /api/maps/awake` before `phone-unlock`, or the screen timeout locks the phone before the first question and every answer is "locked" |
| Voice, 2026-11-21 (`port/assistant/eval/voice-turns.sh`: real human speech, LibriSpeech test-clean clips, from the Mac mini speaker at about -15 to -25 dBFS speech level at the phone's mic, Parakeet final pass, Pocket alba, claude-haiku-5-5) | Brain questions ("What is slang?", its follow-up "What is slang, properly speaking?", "Is there not a meridian everywhere?", "Who began the quarrel? Was it the Mormons?"), 5 turns: end of speech to first audio 2.62 to 2.85 s. Silence 900 ms every time (the question end), transcribe 61 to 95 ms, model first text 1.04 to 1.24 s, brain to the first full sentence 1.44 to 1.65 s, TTS first audio 189 to 233 ms. All five transcribed word for word. The brain is still most of it: the voice agent sends 33 phone tools (about 25.7k characters of schema, about 7.1k tokens; `mod_save` alone 4.5k characters) and a 7.2k-character prompt with every question. A sixth turn overlapped the owner using the phone and is left out. Before this, the Mac speaker was not heard at all: the Mac's default output is the HDMI monitor, and the Mac mini Speakers sat at 4% volume (`eval/macplay` now picks the device and sets its volume for the run) |
| Wake event to listening | 237 to 319 ms (haptic and chime included) |
| Wake word hits, synthetic voices, clean | Hey Ovaltine 98.7% (with the bare "Ovaltine", boost 2.0, threshold 0.15), Computer 100%, Hey Computer 97% (78 clips each) |
| Wake word hits with speech babble 10 dB under it | Hey Ovaltine 88.5% (71% before the tuning), Computer 87 to 90%, Hey Computer 86% |
| False accepts, LibriSpeech test-clean read speech | 0 in 2.2 h for each phrase at the old settings; 0 in 1.1 more hours for the tuned Hey Ovaltine |
| Wake model CPU while there is sound | 408 CPU-s per hour of audio, 11% of one A510 core |
| Listening, screen off, room with some sound (`tools/perf/idlerun.sh 120`, mode always) | system busy 1.40% of all CPUs vs 0.30% with mode off; phone-voxd 3.7 s CPU/min (gate open 48% of the time), pw-record 0.47 s/min with 1,406 wakeups/min, pipewire 0.29 s/min with 1,407 wakeups/min; 162 vs 42 context switches/s |
| Mode off | no process, microphone closed (`pgrep -f "phone-voxd kws"` is empty); same idle numbers as before the assistant |

The wake word listener did not change on 2026-10-17, so its cost while waiting is the same; the
new pieces (streaming recognizer, Pocket helper) run only inside a session and exit after it.

Battery: not measured (the phone sits on the Mac's USB, which charges it). From the CPU numbers,
"always" adds roughly 50 to 100 mW (CPU, the PipeWire graph waking 23 times a second, the codec
and ADSP capture path), about 0.3 to 0.5 %/h, UNVERIFIED. The PipeWire quantum caps at 2048
frames (43 ms), so `--latency 200ms` does not cut the wakeups. That is why the default is `auto`.

Choice of wake phrase: "Computer" detects best in noise but is said in normal talk (more
false wakes in real life than read speech shows); "Hey Ovaltine" is unique but weaker in
noise. Since then the wake word is the agent's name; the default is "Hey Agent" (2026-11-18).

Microphone: until 2026-10-16 evening `ADC1 Volume` was 0 of 20 and the capture was nearly silent
(quiet room rms 0.0002). The UCM now sets 16 (docs/HARDWARE.md); a quiet room then reads rms
0.0018 median, 0.0053 at the 99th percentile, which sets the wake gate (3.5x the background,
floor 0.004).

## Files
- `~/.local/share/phone/assistant/config.json`: `wake`, `phrase`, `voice`, `speed`, `agent` (for tasks), `model` (the voice agent's), `thread` (the Voice thread), `readSpeed` (Speak Screen).
- `tasks.json` next to it: the latest 40 tasks. `agent/opencode.json`: the voice agent (written by agents.mjs, edits are overwritten).
- `~/.local/share/phone/ocserve.env`: the OpenCode server's password (mode 600).
- `keywords-active.txt` next to it: the phrase the listener uses (rewritten on change).

## Owner checklist (needs a person)
- Hold the power key with the screen on: after half a second the edge lights up and it listens.
  A short press still locks. (bin/power-key, 2026-10-16; not tried with a finger yet.)
- Say "Hey Ovaltine, what time is it" from arm's length with the phone on the charger
  (default mode), then from across the room. Try "set a timer for one minute", "turn on the
  flashlight", "open camera", and a question for the agent.
- Listen to `port/assistant/samples/pocketd-*.wav` (natural) and the others (classic), and pick a voice in Settings > Agents.
- Pick the wake phrase and mode in Settings > Agents.

## Not done
- Brain time (measured 2026-11-21 above): trimming what the voice agent gets with every question was planned and
  not done (the owner asked to wrap up). Candidates: drop `mod_save`, `mod_list` and `mod_toggle` from the voice role
  (mods go through phone_task), and give plain questions an agent without the screen-driving tools and the long
  phone-use rule (about 10k characters). Each needs an A/B on the phone with `eval/voice-turns.sh`.
- The overlay drives the surface itself until overlay.js has the claim hook (`port/assistant/proposals/overlay-hook.md`).
- No speaker verification.
- First audio for a phone question is 2.3 to 3.5 s after the end of speech (2026-10-22 05:00), 3.3 to 7 s when
  the provider is slow (the same night at 02:00). Our part is about 0.95 s: 0.7 s of endpoint silence, 0.03 to
  0.17 s of whisper, 0.1 to 0.15 s to the first audio; the rest is the model's first text (claude-haiku-5-5,
  about 7k tokens of context, mostly the phone tools' schemas), which swung from 1.3 to 6.7 s over the night
  of 2026-10-21 for the same prompt. Asking the brain speculatively on the pause's whisper text was built and
  measured on 2026-10-22, then taken out: the speculative whisper pass starts at 240 ms of silence and takes
  about 430 ms, so its text arrives as the 700 ms window closes and the brain gained nothing.
  What would help on our side: a shorter end of turn when the text is plainly a finished question, which
  needs a faster first whisper pass.
- Wake word accuracy is measured on synthetic voices; real voices and far-field use need the owner.
