# Voice typing (offline)

The final text comes from NVIDIA Parakeet TDT 0.6B v2 (int8, sherpa-onnx), run by the helper `phone-sttd`, driven
by `shell/dictation.mjs` (since 2026-11-17; whisper base.en through `phone-whisperd` before, and still the fallback
when the Parakeet folder is missing). Nothing leaves the phone. Files live in `~/.local/share/phone/voice`
(`bin/phone-sttd`, `bin/phone-whisperd`, `models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8/`,
`models/ggml-NAME.bin`, `config.json`). Details and numbers: port/voice/README.md, the maintainer's unpublished notes.

## Models
`POST /api/dictation/config {"model": NAME}` picks one; `GET /api/dictation` lists them. A NAME is a whisper file
(`base.en-q8_0` for `models/ggml-base.en-q8_0.bin`) or a sherpa-onnx folder under `models/` (`sherpa-onnx-...`).
Both helpers read the same stdin protocol (`T id nsamples audio_ctx` + 16 kHz s16 samples). The wake word's second
check (assistant.mjs) keeps whisper base.en whatever the model: its list of near misses was measured on whisper's text.

Measured 2026-11-17 on the phone, 372 clips: 62 typical requests (apps, settings, searches, "type X into Notes", names,
numbers, web addresses, punctuated dictation, questions), each in a Mac voice and a Piper voice (TTS files, nothing
played), quiet, with pink noise at 10 dB SNR and with babble at 6 dB SNR. Word error rate after normalisation (numbers
as digits), decode time median on cores 4-7, 4 threads (Parakeet on 4-6, 3 threads as it runs now: 249 ms):

| Model | All | Quiet | Pink noise | Babble | Decode | Load |
|---|---|---|---|---|---|---|
| whisper base.en q8_0 (before) | 16.2% | 7.5% | 10.1% | 31.0% | 358 ms | 0.26 s |
| Parakeet TDT 0.6B v2 int8 (now) | 11.5% | 7.0% | 8.1% | 19.4% | 222 ms | 2.9 s |
| whisper small.en q8_0 | 10.0% | 5.9% | 8.7% | 15.3% | 1746 ms | 0.39 s |
| Parakeet TDT 110M int8 | 15.7% | 9.8% | 12.7% | 24.8% | 91 ms | 1.0 s |
| Moonshine base (quantized) | 26.1% | 9.8% | 17.8% | 50.7% | 107 ms | 0.85 s |
| whisper base.en with app and contact names as the prompt | 26.4% | 31.6% | 9.2% | 38.5% | 617 ms | |

small.en is the most accurate but takes 1.7 s a request; large-v3-turbo has a bigger encoder still and was not run.
The prompt helped names and apps but made whisper loop on numbers ("Set an alarm..." 269% WER) and doubled the time.
Parakeet writes punctuation and capitals; `tidy()` in dictation.mjs turns its British forms ("per cent", "6.45am",
"at 9.15") into "percent", "6:45 AM", "at 9:15", and a spoken address ("reddit dot com slash r slash linux") into
reddit.com/r/linux.

### Names (apps, contacts, phone words)
Parakeet gets ordinary speech right and mishears names: "open wage rate" (Waydroid), "call Tobias Lindfist",
"restart Hypolend". Since 2026-11-17 the final text goes through `shell/speechfix.mjs`, which snaps a
near miss to the phone's own words by sound and spelling: installed app names (`/api/apps`), contacts
(`/api/contacts`, full name and first and last name), Settings names with an uncommon word (`shell/ui/settings-index.js`)
and a short list of phone words (`PHONE_WORDS`: Bluetooth, Wi-Fi, Hyprland, Snapdragon, Do Not Disturb ...).
Guards, so ordinary speech stays as said:
- Ordinary words (the keyboard's 60k word list, `/usr/local/lib/phone-osk/data/en.words`) change only right after a
  cue ("call", "text", "message", "email", "open", "launch", "close", "restart", "turn on/off", "switch to"), and
  after a contact cue only to a contact, after the others only to an app or phone word.
- With no cue, only an uncommon word may change, only to an entry the recognizer could not know ("Lindqvist", not
  "Camera"), and only on a close match. Half a contact's name ("Demir") needs a cue.
- A single very common word ("my", "mom", "check") or a span starting or ending on one never changes, nor does a
  plural ("Notification Settings").
The vocabulary is built when a turn starts and dropped with the speech model (30 s after use): no cost while idle.
The pass takes about 1 ms. The final event carries `fixes` (how many spans changed); the changes themselves are
logged only with the assistant's debug log on. Off: `{"fix": false}` in `voice/config.json` or `DICTATION_FIX=0`.

Measured 2026-11-17: the 372 clips above plus 354 new ones (59 requests heavy in app names,
made-up contacts and phone words, plus 12 ordinary dictation sentences with words close to app names), word error
rate before and after:

| Set | Before | After |
|---|---|---|
| all 726 clips | 18.9% | 17.6% |
| names (old set) | 22.4% | 16.0% |
| contacts (new) | 47.9% | 41.9% |
| app names (new) | 27.8% | 26.0% |
| phone words (new) | 34.3% | 31.2% |
| dictation (both sets) | 5.1% / 15.5% | unchanged, no clip changed |

41 of 726 clips changed, all for the better; on 40,873 ordinary English sentences (Tatoeba) 2 changed (0.005%).
Through the real listen path on the phone (port/voice/test/stt-pipe.mjs: dictation.mjs with the assistant's end of
turn rules, each clip fed in real time as the microphone), 118 of the new clips (quiet and babble): 38.8% -> 36.6%
(quiet 17.4% -> 14.1%, contacts 30.0% -> 21.4% quiet), 11 clips changed, none for the worse, no dictation clip touched.

Parakeet's own hotwords (sherpa-onnx `modified_beam_search`) work since the same day: they need `bpe.vocab` in the
model folder, which `port/voice/build.sh` writes from `tokens.txt` (it is the same file as the SentencePiece vocabulary
inside NVIDIA's `.nemo`, checked piece by piece). They are not on: with 2 paths and score 0.8 they helped names but
made numbers and babble worse (all 726 clips 18.3% against greedy's 18.9%, old set 11.7% against 11.3%) and cost
28 ms; at score 1.5 they put names into silence ("zhou declan quinn open image viewer"). To try them:
`STTD_METHOD=modified_beam_search STTD_PATHS=2 STTD_HOTSCORE=0.8` in phone-sttd's environment and an `H` request
with one phrase per line.

## API
- `GET /api/dictation` -> `{ok, available, state: idle|loading|listening|transcribing, loaded, model, models, text}`
- `POST /api/dictation/start {client?, silenceMs?=1100, maxSeconds?=30, noSpeechMs?=7000, partials?=true, stream?=false}`
  opens the microphone through `pw-record --target phone-voice --raw` (fallback `parec`). `--raw` matters: without it
  pw-record writes a container to the pipe, Sun AU with big-endian samples since PipeWire 1.6.10 (10-29; WAV before,
  which dictation stripped), read here as full-scale noise, so requests and voice typing came back empty or invented
  until 2026-11-07 (302de6e). A header at the start of the recorder's output is now logged loudly and the next
  source used, never read as audio (`headerKind`, shell/test/dictation-format.test.mjs). The source is "Voice (echo cancelled)", a
  PipeWire echo-cancel source (`/etc/pipewire/pipewire.conf.d/60-phone-voice.conf`: WebRTC echo cancellation against
  what the speaker plays, noise suppression, high-pass; both mics mixed; about 20 dB less speaker echo, 9% of a core
  only while recording, nothing while idle). Without that node it records from the default source, the raw stereo
  Mic (AMIC1 top, AMIC5 bottom), which the wake word also uses; `DICTATION_TARGET=""` forces the default. `stream:true`
  also runs the streaming recognizer (`~/.local/share/phone/assistant/bin/phone-voxd asr`, NeMo
  fast conformer): partial text comes from it as you speak (events carry `stream:true`), no
  whisper passes run during speech, and a sound that gives no words does not end the turn. A
  server module can register `setHook(client, {endMs(text), accept(text)})` (dictation.mjs) to
  shorten the silence once the text looks complete or to use the streamed text as the final text.
  The final event then carries `source` (stream, whisper or whisper-spec: "whisper" means the final model, Parakeet
  now) and `streamText`.
- `POST /api/dictation/prewarm {ms?=30000}` loads the streaming recognizer now (0.8 to 1.1 s) so a
  `stream:true` start within `ms` (1 to 60 s) finds it ready; unused, it is killed then. It waits on
  its input with no CPU (0 ticks in 3 s); RAM about 300 MB while it waits.
- `POST /api/dictation/stop {cancel?}` -> `{ok, text}` after the final transcription.
- `POST /api/dictation/config {model}` picks a model file that exists (not while listening).
- Event on `/api/events`: `{type:"dictation", state, text?, final?, level?, why?, error?, client?}`.
  `text` with `final:false` is a partial (the whole utterance so far, about every second);
  `state:"idle"` with `final:true` is the end (`why`: silence, stop, max, no-speech, cancel).
  `level` (0 to 1) is sent about 8 times a second while listening, for a mic meter.

## Behavior
Recording only starts on a start call and a low-urgency "Listening" notification stays until it
ends. A simple energy VAD (adaptive noise floor) ends the utterance after 1.1 s of silence. The
helper loads on the first start (while recording already runs) and exits 60 s after the last use, Parakeet after
30 s: it holds about 1 GB while loaded (whisper base.en 131 MB). Parakeet takes 2.5 to 4.4 s to load, so the first
short request after a rest can wait for it: end of speech to text 0.98 s warm against 1.89 s cold for "How long will
my battery last?", 1.48 against 2.15 s for "What kernel is this phone running?", the same for long sentences.
The final model is pinned to cores 4-6 with 3 threads and the streaming recognizer to core 7 alone (2026-11-17;
`DICTATION_CPUS`, `DICTATION_THREADS`, `DICTATION_ASR_CPUS`): on shared cores the final pass starved the streaming
recognizer, short commands got no streamed words and waited 3.4 s. The final `dictation` event carries
`asr: {loadMs, readyMs, at, endAt}` (the recognizer's load, when it was ready, how far it had decoded, where the
turn ended, in seconds of audio) to spot that again.

The real listen path with clips as the microphone (port/voice/test/stt-pipe.mjs, the assistant's end-of-turn hook,
124 clips, quiet and babble, 2026-11-17): word error rate 19.0% before (quiet 7.0, babble 30.9), 12.6% after (quiet
6.8, babble 18.4); end of speech to final text median 1.79 s before (p90 3.65 s, 19 of 124 over 3 s), 1.46 s after
(p90 1.59 s, 3 over 3 s). Most of the 1.46 s is the end-of-turn pause itself (1.3 s for an open request). Latency (uiperf lane, 2026-10-18): the streaming recognizer prints its first word about 0.60 s of audio after speech starts (the model's lookahead, the same with the process warm); load 0.8 s; the server and pipe add 0.14 s. A prewarm gains at most 0.1 s, so the keyboard does not prewarm on every show. The first word is the model's emission lag: 0.99 s of audio after speech starts, 0.86 s since 2026-10-19 with a blank penalty of 1.5 (`VOXD_ASR_BLANK`, set by dictation.mjs, `DICTATION_ASR_BLANK` overrides; same words on 16 clips and 7 sentences). `phone-voxd asr` also reads `VOXD_ASR_METHOD`, `VOXD_ASR_HOTWORDS` and friends for models that support them (the NeMo model is greedy only). Install: `voice/build.sh` on the phone, models copied to `models/`.

Whisper's encoder context (whisper models only; phone-sttd ignores it): dictation.mjs sends at least 384 (`MIN_AUDIO_CTX`) for clips under 6.4 s. The
helper's own size for a short clip (50 per second plus 64, at least 128) made whisper loop or cut words on
short commands (2026-10-22, 12 clips: one 220-word loop, "Cancel the timer" read as "cancel"); at 384 all
12 were right, at 330 to 435 ms instead of 150 to 230. A pass with no answer after 8 s, or a looping one,
gives way to the streamed text, and a late pass kills the helper (it loads again on next use) so it
does not keep four cores busy. The `dictation` idle event carries `streamText` and `whisperText`.
