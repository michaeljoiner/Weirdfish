# assistant: on-device voice assistant (wake word, TTS)

Everything runs on the phone, offline. The server side is `phone-seed/shell/assistant.mjs`
(docs: `phone-seed/docs/ASSISTANT.md`); this folder holds the native helper, its build script,
tests and the voice samples.

## Pieces
- `helper/phone-pocketd.cc`: streaming Pocket TTS on onnxruntime (the default voices since
  2026-10-17). Same stdin/stdout protocol as `phone-voxd tts`. It conditions on the voice once at
  load and keeps that state, then decodes audio after the first 2 frames of each sentence, so
  first audio is 60 to 90 ms. sherpa-onnx's own Pocket path makes the whole sentence first
  (386 to 1211 ms here). Build: `g++ -O2 -std=c++17 -I dl/ortinc ... -lonnxruntime` (build.sh).
  Needs `tokens.tsv` in the model folder (`tools/pocket-tokens.py`) and either a 24 kHz 16-bit
  voice clip or a `.state` file (the lm_main state after the voice prefill, no encoder needed) in
  `models/pocket-voices/`. Alba uses Kyutai's english_2026-10 model with Kyutai's own alba state
  since 2026-11-21 (below); Caro, Peter and Stuart stay on the 2026-01 export.
- `tools/pocket-export-2610.py`, `tools/pocket-quantize-2610.py`, `tools/pocket-verify-2610.py`: export english_2026-10 to the same five-graph layout as the 2026-01 sherpa-onnx package,
  on the Mac. The export is written against `pocket-tts` 4.0.1 from PyPI (FlowLMModel and its
  config); the weights are `kyutai/pocket-tts-without-voice-cloning`
  `languages/english_2026-10/model.safetensors`, the voice is its `embeddings/alba.safetensors`
  (a ready KV cache, so no voice encoder). text_conditioner reuses KevinAHM's one-Gather graph
  with the 2026-10 table; the Mimi decoder is KevinAHM's english_2026-04 `mimi_decoder`, whose
  weights equal 2026-10's tensor by tensor. Quantizing matches KevinAHM's exporter
  (`quantize_dynamic`, MatMul, QInt8). Graphs are clamped to ONNX IR 8 for onnxruntime 1.28.2.
  Steps, each a heavy job on the Mac:
  `pocket-export-2610.py WEIGHTS ALBA K04_DIR OUT` (K04_DIR holds KevinAHM's english_2026-04
  `mimi_decoder.onnx` and `text_conditioner.onnx`), `pocket-quantize-2610.py OUT`,
  `pocket-verify-2610.py OUT tokenizer.model [.int8]`. Checks: lm_main against torch, 3.8e-6 max
  difference; the full pocketd loop at temperature 0 against `pocket-tts` itself, correlation
  1.00000 on two sentences (fp32). The int8 graphs drift from that sample by sample, as the 2026-01
  int8 ones do, but end within a frame of it and whisper transcribes both word for word.
  The 7m model (`english_2026-10_7m`) is not supported by this exporter (grouped KV heads, a rank
  LUT, a different flow head); it was not needed.
- `helper/phone-voxd.c`: one small C program around the sherpa-onnx C API. `tts` mode stays
  loaded and streams 16-bit PCM per sentence on stdout; `kws` mode reads 16 kHz audio on stdin
  (from `pw-record --raw`) and prints `{"wake":...}`. An energy gate in front of the keyword model
  runs it only while there is sound (0.8 s pre-roll, 1.5 s hang). `asr` mode is a streaming
  recognizer (NeMo fast conformer transducer or zipformer) used by dictation.mjs with
  `stream:true`: partial text as you speak, final text about 20 to 80 ms after the input ends.
  Env knobs for `asr`: `VOXD_ASR_BLANK` (blank penalty; dictation.mjs sets 1.5, first word 0.13 s sooner),
  `VOXD_ASR_METHOD`, `VOXD_ASR_PATHS`, `VOXD_ASR_HOTWORDS`, `VOXD_ASR_HOTSCORE`, `VOXD_ASR_UNIT`, `VOXD_ASR_BPEVOCAB`
  (beam search and hotwords; the NeMo model is greedy only in sherpa-onnx).
- `build.sh`: run on the phone as the phone user, or by `rootfs/build-rootfs.sh`, which bakes all of it into the
  image so the wake word works on first boot. Fetches the prebuilt sherpa-onnx v1.13.8 for
  aarch64, the C header, the voices, the keyword model and the recognizer, then compiles phone-voxd and phone-pocketd
  with gcc/g++. Everything goes to `~/.local/share/phone/assistant/{sherpa,bin,models}`. Every download is checked
  against `pins.sha256` (sha256 and size). `ortinc/` holds the onnxruntime C/C++ headers (MIT, from the
  Microsoft.ML.OnnxRuntime 1.28.0 NuGet package, C API version 28 like the 1.28.2 library in the tarball).
- `test/`: `e2e.mjs` and `observe.mjs` (live runs through the mic), `listen-cost.sh` (listener CPU), `tts-latency.mjs` (first audio, CPU per spoken second), `tts-bench.sh` (CLI RTF and
  RSS) in `bench/`, `asr-check.mjs` (whisper round trip as an intelligibility check),
  `kws-make-positives.sh` and `kws-eval.mjs` (wake word hits and false accepts),
  `intents.test.mjs` (the local intent parser, runs on the Mac).
- `tools/kws-tokens.py`: turns a new wake phrase into keyword tokens (needs sentencepiece).
- `samples/`: one WAV per candidate voice, same text, for listening.
- `proposals/`: exact changes for files other lanes own (power key, overlay hook).

Install or update on the phone:
```
mkdir -p ~/.local/share/phone/assistant/src && cp -r port/assistant/* ~/.local/share/phone/assistant/src/
bash ~/.local/share/phone/assistant/src/build.sh
# more voices (each about 65 MB):
cd ~/.local/share/phone/assistant/dl && for m in matcha-icefall-en_US-ljspeech vits-piper-en_US-norman-medium; do
  curl -fsSLO https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/$m.tar.bz2 && tar xjf $m.tar.bz2 -C ../models; done
curl -fsSL -o ../models/vocos-22khz-univ.onnx https://github.com/k2-fsa/sherpa-onnx/releases/download/vocoder-models/vocos-22khz-univ.onnx
```

## Licenses
| Component | License | Source |
|---|---|---|
| sherpa-onnx (prebuilt libs and C header) | Apache-2.0 | https://github.com/k2-fsa/sherpa-onnx |
| onnxruntime (inside the sherpa-onnx tarball) | MIT | https://github.com/microsoft/onnxruntime |
| espeak-ng (phonemizer, linked into sherpa-onnx for all voices here) | GPL-3.0 | https://github.com/espeak-ng/espeak-ng |
| Matcha-TTS LJSpeech model | MIT code, LJSpeech data public domain | https://github.com/shivammehta25/Matcha-TTS, https://keithito.com/LJ-Speech-Dataset/ |
| Vocos 22 kHz vocoder | MIT | https://github.com/gemelo-ai/vocos |
| Piper voices kristin, norman, john (US), cori (UK), medium | LibriVox recordings, public domain; trained from scratch (john from kristin) | https://huggingface.co/rhasspy/piper-voices, https://brycebeattie.com/files/tts/ |
| Pocket TTS int8 ONNX export (default voices) | CC BY 4.0 weights (Kyutai), export by KevinAHM, packaged by sherpa-onnx | https://huggingface.co/kyutai/pocket-tts, https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models (sherpa-onnx-pocket-tts-int8-2026-01-26) |
| Pocket voice clips caro_davy, peter_yearsley, stuart_bell | CC0 (kyutai/tts-voices voice-zero) | https://huggingface.co/kyutai/tts-voices |
| Pocket voice clip alba-mackenna announcer | CC BY 4.0 (kyutai/tts-voices alba-mackenna) | https://huggingface.co/kyutai/tts-voices |
| Pocket TTS english_2026-10 weights and alba voice state (Alba since #114), exported here | CC BY 4.0 (Kyutai) | https://huggingface.co/kyutai/pocket-tts-without-voice-cloning |
| Pocket Mimi decoder and text conditioner graphs (english_2026-04 export, reused for 2026-10) | CC BY 4.0 weights (Kyutai), export by KevinAHM | https://huggingface.co/KevinAHM/pocket-tts-onnx |
| onnxruntime 1.28.2 C/C++ headers (for phone-pocketd) | MIT | https://github.com/microsoft/onnxruntime |
| Keyword spotter sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01 (wake word) | Apache-2.0 (model card) | https://github.com/k2-fsa/sherpa-onnx/releases/tag/kws-models |
| NeMo streaming fast conformer transducer en 80 ms int8 (streaming recognizer) | CC BY 4.0 | https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models |
| Supertonic 2 int8 (voices Nova, Milo) | MIT code, OpenRAIL-M weights (use restrictions, no fee) | https://huggingface.co/Supertone/supertonic-2, sherpa-onnx-supertonic-tts-int8-2026-03-06 |
| Supertonic 3 int8 (tested, not used: 3x slower than v2 here) | MIT code, OpenRAIL-M weights | https://huggingface.co/Supertone/supertonic-3 |
| Kokoro-82M v1.0 (samples only: RTF about 1.0 on 4 big cores) | Apache-2.0 | https://huggingface.co/hexgrad/Kokoro-82M, kokoro-multi-lang-v1_0 |
| NeuTTS Air (benchmarked, not used: 30.6 tok/s, needs 50) | Apache-2.0 | https://huggingface.co/neuphonic/neutts-air (gated), mirror mradermacher/neutts-air-GGUF |
| DNSMOS models (Mac-side scoring only, not shipped) | MIT | https://github.com/microsoft/DNS-Challenge |
| Kitten TTS mini 0.8 (tested, not used: RTF 0.42, no gain over Pocket) | Apache-2.0 | https://github.com/KittenML/KittenTTS |
| Kitten TTS nano 0.8 (tested, not used) | Apache-2.0 | https://github.com/KittenML/KittenTTS |
| Keyword model sherpa-onnx-kws-zipformer-gigaspeech-3.3M | Apache-2.0 | https://github.com/k2-fsa/sherpa-onnx/releases/tag/kws-models |
| LibriSpeech test-clean (false accept test only, not shipped) | CC BY 4.0 | https://www.openslr.org/12 |

espeak-ng is GPL-3.0. We use it unmodified inside the prebuilt sherpa-onnx library on the
owner's own phone; anyone redistributing an image with it has to offer its source.
Voices left out on license grounds: lessac and amy (Blizzard 2013 Lessac data, research
license; amy is a lessac fine-tune), hfc_female and hfc_male (CC BY-NC-SA), ryan (RyanSpeech,
non-commercial), libritts_r (CC BY 4.0, fine, but a lessac fine-tune). No Google or Apple
assets anywhere. openWakeWord and microWakeWord were not used: openWakeWord's pretrained
models are CC BY-NC-SA 4.0 (https://github.com/dscripka/openWakeWord#license) and both need a
trained model per phrase, while sherpa-onnx keyword spotting takes any phrase with no training.

## Measured (phone, 2026-10-16, other lanes active)
TTS, resident helper, warm, "Okay, I set a timer for five minutes." (`test/tts-latency.mjs`):

| Voice | Threads | First audio | CPU-s per spoken s | RSS |
|---|---|---|---|---|
| Matcha LJSpeech (default) | 4 | 134-140 ms (short), 217 ms (8 words) | 0.25 | 219 MB |
| Matcha LJSpeech | 2 | 249-367 ms | 0.25 | 219 MB |
| Piper kristin medium | 4 | 133-217 ms | 0.29-0.31 | 214 MB |
| Piper kristin medium | 2 | 230-357 ms | 0.24-0.26 | 211 MB |
| Piper kristin medium | 1 | 244-415 ms | 0.14 | 208 MB |
| Kitten nano int8 | 2 | 744-989 ms | 0.53-0.86 | 150 MB |
| Kokoro fp32 | 4 | 1.6-2.1 s | 3.5-3.9 | 525 MB |

Load: 1.2 s (Piper), 1.5 s (Matcha), plus a 100 ms warm-up. CLI real-time factor (4 threads,
big cores): Piper medium fp32 0.07, Piper int8 0.17 (int8 is slower on this CPU), Matcha 0.08,
Kitten nano 0.25, Kokoro fp32 0.8, Kokoro int8 3.0. Whisper small.en transcribed the Matcha,
Kokoro and Kitten samples word for word; Piper voices dropped or misheard one short phrase each.

Wake word (`test/kws-eval.mjs`, 1 thread on cores 0-3; first table at threshold 0.25, score 1.0). Hits on
78 synthetic clips per phrase (24 voices, 2 sentences, 2 speeds), with LibriSpeech speech mixed
under them at 10 dB and 5 dB SNR:

| Phrase | Clean | 10 dB babble | 5 dB babble |
|---|---|---|---|
| Hey Ovaltine | 97% | 71% | 41% |
| Computer | 100% | 87% | 73% |
| Hey Computer | 97% | 86% | 67% |

Tuned "Hey Ovaltine" (also the bare "Ovaltine", boost 2.0, threshold 0.15): 98.7% clean, 88.5% at
10 dB. A real voice (Mac `say`, next to the phone) saying "Hey, Ovaltine" with a pause was missed by
the two-word keyword even at threshold 0.08 while whisper heard it exactly; the bare word caught it.
False accepts on LibriSpeech test-clean (read speech): 0 in 2.2 h for all four phrases at the old
settings, 0 in a further 1.1 h for the tuned Hey Ovaltine.
The model costs 408 CPU-s per hour of audio while it runs (about 11% of one A510 core); the gate
stops it in silence.

## Measured 2026-11-21: Alba on english_2026-10 against 2026-01
`test/tts-latency.mjs pocketd DIR 1 4-7`, the same four sentences, three rounds each, old and new
taking turns in one session, same phone-pocketd build. Old: 2026-01 int8 with the alba clip,
temperature 0.7. New: 2026-10 int8 with `alba-2610.state`, temperature 0.3 (that model's default).

| | First audio | RTF | CPU-s per spoken s (one core) | Peak RSS | Load |
|---|---|---|---|---|---|
| 2026-01 (before) | 125 to 155 ms | 0.554 to 0.600 | 0.61 to 0.63 | 442 to 476 MB | 1.87 to 1.89 s |
| 2026-10 (now) | 121 to 151 ms | 0.535 to 0.579 | 0.59 to 0.61 | 442 to 448 MB | 1.21 to 1.51 s |

RTF is (gen - first audio) / audio. Streaming is the same: audio after 2 frames, then 4-frame
chunks; the worst chunk arrived 21 to 24 ms after the audio before it ran out (2026-01: 26 to 32 ms).
The 2026-10 model also says the same text about 10% shorter (7.52 s against 8.24 s for the weather
sentence). Whisper small.en transcribed the 2026-10 sample word for word; the 2026-01 sample had
"Dome" for "Done". The 2026-10 output is 3.6 dB louder at the same gain, so Alba's gain is 0.7.
These absolute numbers are higher than the 2026-10-17 table below (other work was running on the
phone); only the side-by-side comparison counts.
Rollback: in `phone-seed/shell/assistant.mjs` set alba back to `dir: POCKET_DIR`,
`ref: "alba-mackenna_announcer.wav"`, `gain: 1.0` and drop `temp`, then push. The 2026-01 model and
clip are untouched; the previous binary is `bin/phone-pocketd.2026-10-17` (the new one reads both).

## Measured 2026-10-17 (big cores uncapped, kernel #103)
`test/tts-latency.mjs` (pocketd, 1 thread, cores 4-7) against Matcha (4 threads), warm:

| Voice | First audio | CPU-s per spoken s | RSS |
|---|---|---|---|
| Pocket via phone-pocketd (default) | 72 to 92 ms | 0.30 to 0.39 | 478 to 506 MB |
| Pocket via sherpa-onnx (phone-voxd pocket) | 386 to 1211 ms (whole sentence first; caps on) | 1.0 to 1.2 (2 threads) | 597 MB |
| Matcha LJSpeech | 72 to 196 ms | 0.26 to 0.39 | 215 MB |

Threads for pocketd: 1 thread had the lowest CPU cost per spoken second (2 threads: same first audio, 0.86 CPU-s per
spoken s; 4 threads: 2.0). Whisper small.en transcribed all four Pocket voices word for word except one "Tonight"
heard as "The night". Streaming recognizer: `test/asr-stream.mjs`; end to end with a real voice: `test/mac-voice.sh`
(numbers in docs/ASSISTANT.md).
