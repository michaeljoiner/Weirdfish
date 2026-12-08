#!/bin/bash
# SPDX-License-Identifier: MIT
# Build phone-voxd and fetch the assistant's models, on the phone (as the phone user) or in the image build
# (rootfs/build-rootfs.sh, #347, so the wake word works on first boot). Idempotent.
#   ~/phone/../port/assistant/build.sh        or copy this folder to the phone and run it there
# Everything lands in ~/.local/share/phone/assistant (ASSISTANT_DIR): sherpa/ (prebuilt sherpa-onnx, Apache-2.0),
# bin/phone-voxd, bin/phone-pocketd, models/. Network is needed only on the first run. Downloads are cached in
# ASSISTANT_DL (default dl/ inside it) and each is checked against pins.sha256; ASSISTANT_REQUIRE_PINS=1 also stops
# on a download that has no pin. Needs curl, tar, bzip2, python3, ffmpeg, gcc and g++ (base-devel).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
A=${ASSISTANT_DIR:-$HOME/.local/share/phone/assistant}
V=1.13.8
SH=sherpa-onnx-v$V-linux-aarch64-shared-cpu
R=https://github.com/k2-fsa/sherpa-onnx/releases/download
DL=${ASSISTANT_DL:-$A/dl}
PINS=$HERE/pins.sha256
mkdir -p "$DL" "$A/models" "$A/bin"
cd "$DL"
# fetch URL FILE: download once, then check FILE against its pin (sha256 and size); a bad file is removed.
fetch() {
  [ -s "$2" ] || { curl -fsSL --retry 3 -o "$2.part" "$1" && mv "$2.part" "$2"; } || { echo "build.sh: could not fetch $1" >&2; return 1; }
  local pin; pin=$(awk -v f="$2" '$1 !~ /^#/ && $3 == f {print $1 "  " $2; exit}' "$PINS" 2>/dev/null || true)
  if [ -z "$pin" ]; then
    [ "${ASSISTANT_REQUIRE_PINS:-0}" != 1 ] || { echo "build.sh: $2 has no pin in pins.sha256" >&2; return 1; }
    return 0
  fi
  local got; got="$(sha256sum "$2" | cut -d' ' -f1)  $(stat -c %s "$2")"
  [ "$got" = "$pin" ] || { echo "build.sh: $2 does not match its pin (got $got, want $pin); removed" >&2; rm -f "$2"; return 1; }
}
fetch "$R/v$V/$SH.tar.bz2" "$SH.tar.bz2"
[ -d "$A/$SH" ] || nice -n 19 tar xjf "$SH.tar.bz2" -C "$A"
ln -sfn "$SH" "$A/sherpa"
fetch "https://raw.githubusercontent.com/k2-fsa/sherpa-onnx/v$V/sherpa-onnx/c-api/c-api.h" c-api.h
# Models: the default voice, the wake word model, Silero VAD. More voices: voices.sh.
model() { fetch "$R/$1/$2.tar.bz2" "$2.tar.bz2"; [ -d "$A/models/$2" ] || nice -n 19 tar xjf "$2.tar.bz2" -C "$A/models"; }
model tts-models vits-piper-en_US-kristin-medium
model kws-models sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01
# Default voices (Pocket TTS) and the streaming recognizer for the assistant.
model tts-models sherpa-onnx-pocket-tts-int8-2026-01-26
model asr-models sherpa-onnx-nemo-streaming-fast-conformer-transducer-en-80ms-int8
P=$A/models/sherpa-onnx-pocket-tts-int8-2026-01-26
[ -s "$P/tokens.tsv" ] || python3 "$HERE/tools/pocket-tokens.py" "$P"
# Alba speaks with Kyutai's english_2026-10 model (#114). It has no download: export it on a Mac with
# tools/pocket-export-2610.py and tools/pocket-quantize-2610.py (docs in README.md), then copy lm_main.int8,
# lm_flow.int8, decoder.int8 and text_conditioner .onnx to models/pocket-tts-english_2026-10 and alba.state
# to models/pocket-voices/alba-2610.state. tokens.tsv is the 2026-01 one (same tokenizer).
P2=$A/models/pocket-tts-english_2026-10
[ ! -d "$P2" ] || [ -s "$P2/tokens.tsv" ] || cp "$P/tokens.tsv" "$P2/"
[ -d "$P2" ] || echo "note: $P2 missing: Alba is not offered and the assistant uses Caro until it is exported (see README.md)"
# Voice clips for Pocket, cut to 10 s and made 24 kHz mono 16-bit (licenses in README.md).
mkdir -p "$A/models/pocket-voices"
HF=https://huggingface.co/kyutai/tts-voices/resolve/main
for v in voice-zero/caro_davy voice-zero/peter_yearsley voice-zero/stuart_bell alba-mackenna/announcer; do
  out="$A/models/pocket-voices/$(echo $v | tr / _).wav"
  [ -s "$out" ] || { fetch "$HF/$v.wav" "$(basename $v).src.wav" && ffmpeg -nostdin -v quiet -y -i "$(basename $v).src.wav" -t 10 -ar 24000 -ac 1 -c:a pcm_s16le "$out"; } || exit 1
done
# onnxruntime C/C++ headers for the library inside the sherpa-onnx tarball (1.28.2, C API version 28). They are kept
# in ortinc/ (MIT, ortinc/LICENSE): taken from the Microsoft.ML.OnnxRuntime 1.28.0 NuGet package (same API version) on
# 2026-11-23, when github.com/microsoft/onnxruntime answered 404 and 1.28.2 had no package.
# The rpath is relative ($ORIGIN), so the binaries keep working when a release renames the account (rename-user).
nice -n 19 g++ -O2 -std=c++17 -Wall -I"$HERE/ortinc" -o "$A/bin/phone-pocketd" "$HERE/helper/phone-pocketd.cc" \
  -L"$A/sherpa/lib" -lonnxruntime -lpthread -Wl,-rpath,'$ORIGIN/../sherpa/lib'
echo "built $A/bin/phone-pocketd"
nice -n 19 gcc -O2 -Wall -Wno-deprecated-declarations -I"$DL" -o "$A/bin/phone-voxd" "$HERE/helper/phone-voxd.c" \
  -L"$A/sherpa/lib" -lsherpa-onnx-c-api -lpthread -lm -Wl,-rpath,'$ORIGIN/../sherpa/lib'
echo "built $A/bin/phone-voxd"
