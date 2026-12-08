# Notification tones (ui lane, board #56): short, soft, our own (synthesized here, no third-party sound files).
# python3 make-tones.py -> <id>.wav, 24 kHz mono 16-bit, peak -9 dBFS (speaker protection is not running yet: the DSP
# caps the output at -6 dB, and these stay well under it). index.json lists them in order.
import json, math, struct, wave
RATE = 24000
PEAK = 0.355            # -9 dBFS

def env(t, a, d):       # attack a s, exponential decay with time constant d s
    return min(1.0, t / a) * math.exp(-t / d) if a > 0 else math.exp(-t / d)

def note(f, start, dur, d, parts=((1, 1.0),), a=0.004):
    return (f, start, dur, d, parts, a)

def render(notes, length):
    n = int(RATE * length)
    buf = [0.0] * n
    for f, start, dur, d, parts, a in notes:
        s0 = int(start * RATE)
        for i in range(int(dur * RATE)):
            j = s0 + i
            if j >= n:
                break
            t = i / RATE
            v = sum(amp * math.sin(2 * math.pi * f * k * t) for k, amp in parts)
            buf[j] += v * env(t, a, d)
    m = max(abs(x) for x in buf) or 1
    tail = int(0.02 * RATE)
    for i in range(tail):                     # fade the last 20 ms to silence
        buf[n - 1 - i] *= i / tail
    return [x / m * PEAK for x in buf]

MARIMBA = ((1, 1.0), (4, 0.18), (10, 0.05))
BELL = ((1, 1.0), (2.76, 0.35), (5.4, 0.12))
SOFT = ((1, 1.0), (2, 0.12))
TONES = [
    ("chime", "Chime", [note(1046.5, 0, 0.6, 0.18, BELL), note(1568.0, 0.11, 0.7, 0.24, BELL)], 0.85),
    ("glass", "Glass", [note(1760.0, 0, 0.9, 0.32, BELL)], 0.95),
    ("pop", "Pop", [note(660.0, 0, 0.18, 0.045, SOFT, 0.002), note(990.0, 0.06, 0.2, 0.05, SOFT, 0.002)], 0.32),
    ("note", "Note", [note(784.0, 0, 0.5, 0.14, MARIMBA), note(1046.5, 0.09, 0.5, 0.16, MARIMBA), note(1318.5, 0.18, 0.6, 0.2, MARIMBA)], 0.85),
    ("ping", "Ping", [note(2093.0, 0, 0.5, 0.12, SOFT, 0.002)], 0.55),
    ("bloom", "Bloom", [note(523.25, 0, 0.9, 0.3, SOFT, 0.03), note(659.25, 0.07, 0.9, 0.3, SOFT, 0.03), note(783.99, 0.14, 0.9, 0.32, SOFT, 0.03)], 1.05),
]
index = []
for tid, name, notes, length in TONES:
    s = render(notes, length)
    with wave.open(tid + ".wav", "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE)
        w.writeframes(b"".join(struct.pack("<h", int(max(-1, min(1, x)) * 32767)) for x in s))
    index.append({"id": tid, "name": name, "file": tid + ".wav"})
json.dump(index, open("index.json", "w"), indent=1)
print("\n".join("%s %.2fs" % (t[0], t[3]) for t in TONES))

# Ringtones (ui lane, board #75): phrases of about 2.5 s that calls.mjs plays again and again while a call rings, also
# our own. ring-<id>.wav, listed in rings.json (index.json stays the notification tones).
def phrase(freqs, step, d, parts, gap=0.0, start=0.0):
    return [note(f, start + i * step, d * 3, d, parts) for i, f in enumerate(freqs)]
C5, E5, G5, A5, C6, D6, E6, G6 = 523.25, 659.25, 783.99, 880.0, 1046.5, 1174.66, 1318.51, 1567.98
A4, Cs5, Fs5, B5 = 440.0, 554.37, 739.99, 987.77
RINGS = [
    ("ripple", "Ripple", phrase([C5, E5, G5, C6, E6, C6, G5, E5], 0.13, 0.16, MARIMBA) + phrase([D6, C6, A5, G5], 0.13, 0.18, MARIMBA, start=1.25), 2.3),
    ("daybreak", "Daybreak", phrase([A4, Cs5, E5, A5], 0.22, 0.3, BELL) + phrase([B5, A5, Fs5, E5], 0.22, 0.3, BELL, start=1.05), 2.5),
    ("signal", "Signal", [note(f, i * 0.1, 0.09, 0.06, SOFT, 0.003) for i, f in enumerate([880.0, 1174.66] * 6)]
        + [note(f, 1.4 + i * 0.1, 0.09, 0.06, SOFT, 0.003) for i, f in enumerate([880.0, 1174.66] * 6)], 2.6),
]
rings = []
for rid, name, notes, length in RINGS:
    s = render(notes, length)
    with wave.open("ring-" + rid + ".wav", "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE)
        w.writeframes(b"".join(struct.pack("<h", int(max(-1, min(1, x)) * 32767)) for x in s))
    rings.append({"id": rid, "name": name, "file": "ring-" + rid + ".wav"})
json.dump(rings, open("rings.json", "w"), indent=1)
print("\n".join("ring-%s %.2fs" % (t[0], t[3]) for t in RINGS))
