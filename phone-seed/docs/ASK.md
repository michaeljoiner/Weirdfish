# Ask from search

Swipe up on the home screen (or pull down on an Apps page) and type. The sheet still shows the local results as
you type (apps, settings, contacts, events, reminders, notes, files, chats, sums and units). It also reads the text
as a possible question or task: a device command gets an action row on top, a question or request gets an Ask row,
and Go sends it. The answer streams into the sheet, follow-ups keep the context, and bigger jobs run as an agent
task with their live steps and a Stop button. Siri in iOS 26 and Spotlight were the model for the feel; the parts
are the phone's own voice assistant and agents, so there is one implementation per capability.

Code: `shell/ui/search.js` (the sheet, local results, motion), `shell/ui/ask.js` (the ask half: rows, the
conversation, the mic), `shell/ask.mjs` (server: routing, the conversation, events). Built on
`shell/assistant-intents.mjs` (parse), `shell/assistant.mjs` (doIntent, the untrusted-text gate, tasks),
`shell/agents.mjs` (voiceAsk on the resident OpenCode server) and `shell/agentuse.mjs` (phone use).

## Routing

Cheapest first. Each step only runs when the one before had nothing.

1. Local search. In the page, synchronous on every keystroke, exactly as before (no request on the typing path).
   Files and notes are still asked after a 120 to 150 ms pause.
2. Device intent. 60 ms after the typing pauses, `GET /api/ask/parse?q=` runs the voice assistant's own parser
   (`parse()` in assistant-intents.mjs, no new grammar). A command ("turn on wifi", "timer 5 min", "brightness 40",
   "open camera", "mute", "call mom") becomes an action row on top: tap it or press Go and `POST /api/ask` runs it
   through `doIntent()` in assistant.mjs, the same code the voice assistant uses, which calls the same `/api/*`
   routes as the phone tools. The sheet shows one line ("Wi-Fi is on.") with a check. "Open X" and calls close the
   sheet once the app is on its way. A site search ("search youtube for lofi beats", "look up octopus on wikipedia",
   "find tents on amazon"; YouTube, Google, Wikipedia, Amazon, Reddit, DuckDuckGo: `SITE_SEARCH`) opens the site's own
   results page with `POST /api/open {url}` and closes the sheet too (the brain once tapped around YouTube for
   77 s); "search the web for ..." and several steps stay the brain's. The time, date, battery level and weather have no side effects, so they run as
   soon as the typing pauses and show as an answer card (as the calculator line does).
3. Answer. Anything else that reads like a question or a request (a question word, a verb such as make, set, open,
   play, find, a "?", or five or more words: `looksAsk` in ask.js) gets an Ask row on top; other text keeps the Ask
   row just above "Search the web". Go or a tap sends it to the voice brain: `voiceAsk` in agents.mjs, the `voice`
   agent on the resident OpenCode server with the phone tools (MCP, `PHONE_TOOLS_ROLE=voice`) and web search. Each
   question carries the assistant's context line (time, coarse place, a phone snapshot, `contextLine`) and a note that
   the reply is shown as text, not spoken. Text streams into the sheet (deltas batched to one `ask` event per 60 ms).
4. Task. The brain decides, as it does for voice: open-ended changes (build an app, change the look, edit a config)
   go to `phone_task`, which is assistant.mjs `startTask`: one full agent turn through `/api/chat` with a snapshot pair,
   undoable as a turn. The sheet shows "On it..." then the task's live steps (the `assistant-task` events), a compact
   transcript of the last four, Stop, and Open in Agents (the task's thread). Using an app or the browser is phone use
   (`screen_read`, `tap`, `open_url` ...): the moment the brain's first phone-use tool starts, the sheet steps aside
   (closes) so the screen belongs to the app; the agentd pill and edge glow show the run with its own Stop.
   When the brain's answer is a question back (it needs a choice only the owner can make), the run waits ("Waiting
   for you" on the pill), the server brings Home to the front and the sheet opens again with the question, "Your
   answer" in the field and Stop. Go sends the answer as is (`ask.js` answering), the app comes back to the front,
   the sheet steps aside and the brain goes on from where it stopped (docs/AGENT-USE.md).

Which backend and model: OpenCode Go through the resident `phone-ocserve` server, the voice agent's model
(`opencode-go/claude-haiku-5-5` with thinking off, or `model` in `~/.local/share/phone/assistant/config.json`, the same
setting as Settings > Assistant). Tasks run on the owner's default agent (`agent` in that config, else the Agents
app's default), on OpenCode with the same model.

## The session pill (2026-11-18)

Each ask from the sheet is one run in the run registry (`shell/runs.mjs`, docs/AGENT-USE.md "Session pill"), fed from
the `ask` events, so `GET /api/runs` and phone-agentd's pill read the same state as the sheet. While the sheet is open
the pill steps aside (the sheet shows the answer and any question); once it closes (a screen run, or the owner swipes
it away mid-answer) the pill carries the run: the step, Stop, then the end line ("Opened cnn.com", the answer's first
sentence) with Ask more and Chat in its card. `ask.mjs` exports `sheetOpen()` and `turnAlive(key)` for the registry's
watchdog: a turn the server forgot ends failed instead of staying live. A question back answered without a screen step
("No, leave it") ends the run held for it at once (before, "Waiting for you" and the glow stayed for the 3 minute
limit). A screen run waits out a lock instead of stopping (docs/AGENT-USE.md, "Locking mid-run pauses it").

## Latency targets

| Step | Target | How |
|---|---|---|
| Local results | same frame as the key (under 16 ms) | unchanged; nothing in ask.js runs on the keystroke but a timer reset |
| Action row | under 100 ms after the pause | 60 ms debounce, parse is about 1 ms, one localhost request |
| Device intent run | under 400 ms to the confirmation | the toggle routes themselves; Wi-Fi and Bluetooth are the slow ones |
| Quick answer card | under 300 ms (weather under 1.5 s cold) | time, date, battery local; weather cached 15 minutes |
| First answer text | 1.2 to 2 s | `POST /api/ask/warm` when the text first reads like a question: warms the server, the provider connection (`voiceWarm`) and a spare session while the owner still types |
| Task start | "On it" in 2 to 3 s | the brain's own tool call |

## Conversation and cancel

- One conversation per sheet. `shell/ask.mjs` keeps it (OpenCode session id, turns, tokens); a follow-up typed in the
  same sheet continues it. It ends after 10 minutes of quiet, 12 turns or 40k tokens (the voice limits), or when the
  sheet opens fresh: the sheet keeps the conversation while a turn runs and for 2 minutes after the last one ended,
  otherwise it calls `POST /api/ask/reset`. An ended conversation's OpenCode session is deleted 5 s later.
- Questions and answers also go into an Agents chat (titled with the first question), so Open in Agents continues
  them there with the full agent.
- Stop (in the sheet) is `POST /api/ask/stop {turn}`: it aborts the brain's turn (`ask.abort()`, OpenCode's session
  abort), ends the phone-use run it owns (`endOwned("ask:<turn>")`) and stops a task it started (`POST /api/stop
  {thread}`). The agentd pill's Stop and the power key reach it too (server.mjs agentUse `onStop` calls
  `ask.stopAll()`).
- Closing the sheet does not stop anything. A turn that drove the screen shows its answer on the agent's pill for a few
  seconds when the run ends, with no notification (owner, 2026-11-17; docs/AGENT-USE.md). Any other turn that ends
  while the sheet is closed sends a notification with the
  answer (`POST /api/ask/watch {on}` tells the server whether the sheet is open). A task also sends the assistant's
  own "Done" notification. Opening the sheet again shows the conversation.
- Every turn ends on a clear line in the sheet (owner, 2026-11-18: a run that opened cnn.com still read "Thinking",
  "Working" there). A run that drove the screen or a task shows a check and what it did, from the run's own action
  steps (`summary`: "Opened cnn.com", "Tapped "Wi-Fi" (3 steps)", else "Done"); a stop reads "Stopped", a failure its
  error in red. The live transcript (the last four steps) shows only while the turn runs; "Thinking", "Working" and
  "Waiting for the AI service" are status, never steps. On the agent's pill, a run that ended shows the answer (or the
  error) for 5 to 12 s, then fades; a tap closes it.
- A question back that holds the run (`asking`) waits 3 minutes (agentuse `WAIT_ANSWER_MS`). When the run ends without
  an answer (that limit, the pill's Stop, the power key), agentuse's `onRunEnd` tells ask.mjs, and the turn leaves
  "Waiting for your answer" ("Stopped waiting for an answer", or "Stopped"). A new question clears every older turn's
  wait. A plain answer that ends in "?" makes Go send the answer, but shows no Stop and no waiting line: nothing runs.
- When the event stream comes back (phone-server restarted), the sheet asks `GET /api/ask` again: a turn it still shows
  as running or waiting takes the server's state, or ends as "Interrupted: the phone's server restarted." when the
  server no longer knows it.
- A new question while one is in flight replaces it (one answer at a time). Phone use belongs to the turn: agentuse's
  `ownerOf("voice")` is the voice session's key, else `ask:<turn>` (server.mjs), so runs from the sheet are allowed
  only while its turn is in flight, like voice and chat turns.

## Locked phone

No tasks, no brain and no phone use while locked: `POST /api/ask` refuses with `code: "locked"` except the commands the
voice assistant allows on a locked phone (`lockedOk`: time, date, battery, weather, timers, alarms, flashlight, Do Not
Disturb, volume, brightness, mute). The sheet itself cannot open on the lock screen. If the phone locks while the brain
works, its next tool call stops the turn; `/api/assistant/task` and `/api/chat` answer 423 while locked anyway, and
agentuse refuses every step.

## Safety

The same untrusted-text gate as voice (docs/ASSISTANT.md "Text other people wrote", `shell/voicegate.mjs`): the
sheet's conversation resets the gate when it starts, the owner's typed words count as the owner's words, and a web
search or a screen read taints it, so `phone_task`, undo and outward calls then need the Confirm sheet. The gate is
shared with the voice assistant (one at a time in practice).

## Voice

The mic in the field (shown while the field is empty) is voice typing: `POST /api/dictation/start {client: "search",
partials, stream}`. Partial text fills the field and the results follow it; when it ends, two or more words are sent
as a question (Siri), a single word stays a search.

## API

`shell/ask.mjs`, all through `/api/events` type `ask`:

- `GET /api/ask/parse?q=TEXT` -> `{ok, intent: {kind, what, label, icon} | null}`
- `POST /api/ask {text}` -> `{ok, kind: "intent", intent, say, card?}` or `{ok, kind: "brain", turn, conv}`;
  `{ok: false, code: "locked" | "ai-off", say}`
- `POST /api/ask/stop {turn?}`, `POST /api/ask/reset`, `POST /api/ask/warm`, `POST /api/ask/watch {on}`
- `GET /api/ask` -> `{ok, conv, running, turns: [{id, q, a, state, status, summary, kind, taskId, thread, asking, error, steps, at}]}`
- Event `ask {turn, conv, state: thinking|answering|using|task|thread|done|error|stopped, delta?, text?, status?,
  taskId?, thread?, error?, reset?, asking?, summary?}`. `asking` (always sent with done): true when the answer is a
  question and the run waits for it, false when nothing waits. `summary`: the finished line for a run or a task. `reset` means the text so far was the model thinking aloud before a tool call.
- `POST /api/navigate {"view":"ask","text":"Make a mod that "}` opens the sheet on Home with that text in the field, not
  sent, the caret at the end (`search.ask` in search.js). The Mods app's New mod uses it (docs/MODS.md).

## Not done yet

- The answer is plain text (no rich cards from the brain, no links).
- Results from inside apps (messages, mail) beyond contacts, calendar, reminders and notes.
- The task's "Done" notification also shows while the sheet is open.
