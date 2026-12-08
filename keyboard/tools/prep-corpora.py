#!/usr/bin/env python3
"""Turn the downloaded corpora into plain text, one utterance per line, split into train, valid
and test, for tools/build-lm.py and tests/predict_eval.py.

Usage: prep-corpora.py SRC_DIR OUT_DIR [--soda N]

SRC_DIR holds the downloads (see README.md "Data and licences"):
  eng_sentences.tsv                 Tatoeba English sentences            CC BY 2.0 FR
  topical/{train,valid_freq,valid_rare,test_freq,test_rare}.json
                                    Topical-Chat (Amazon), human chat    CDLA-Sharing-1.0
  oasst/prompts.jsonl.gz            OpenAssistant oasst2 prompts         Apache-2.0
  soda/train.parquet                SODA (Allen AI), generated dialogue  CC BY 4.0 (needs pyarrow)

Splits are fixed by id, so every run gives the same held-out text:
  tatoeba   test: id % 400 == 7 (the split used since 2026-10-17); valid: id % 400 == 11
  topical   the dataset's own valid_* and test_* files
  oasst     by message tree: crc32(tree id) % 20 == 0 test, == 1 valid; English, not deleted,
            not marked spam, prompter role only (text people typed)
  soda      train only (it is generated text, never used to score); --soda N keeps the first N
            dialogues (default 400000)
Writes OUT_DIR/{tatoeba,topical,oasst,soda}.{train,valid,test}.txt (soda: train only)."""
import gzip
import json
import os
import re
import sys
import zlib

WS = re.compile(r"\s+")


def clean(s):
    s = s.replace("’", "'").replace("‘", "'").replace("“", '"').replace("”", '"')
    return WS.sub(" ", s).strip()


def tatoeba(src, out):
    fs = {k: open(os.path.join(out, f"tatoeba.{k}.txt"), "w", encoding="utf-8") for k in ("train", "valid", "test")}
    with open(os.path.join(src, "eng_sentences.tsv"), encoding="utf-8") as f:
        for line in f:
            p = line.rstrip("\n").split("\t")
            if len(p) < 3 or not p[0].isdigit():
                continue
            r = int(p[0]) % 400
            k = "test" if r == 7 else "valid" if r == 11 else "train"
            fs[k].write(clean(p[2]) + "\n")
    for f in fs.values():
        f.close()


def topical(src, out):
    parts = {"train": ["train"], "valid": ["valid_freq", "valid_rare"], "test": ["test_freq", "test_rare"]}
    for k, names in parts.items():
        with open(os.path.join(out, f"topical.{k}.txt"), "w", encoding="utf-8") as o:
            for n in names:
                with open(os.path.join(src, "topical", n + ".json"), encoding="utf-8") as f:
                    d = json.load(f)
                for conv in d.values():
                    for turn in conv["content"]:
                        t = clean(turn["message"])
                        if t:
                            o.write(t + "\n")


def oasst(src, out):
    fs = {k: open(os.path.join(out, f"oasst.{k}.txt"), "w", encoding="utf-8") for k in ("train", "valid", "test")}
    with gzip.open(os.path.join(src, "oasst", "prompts.jsonl.gz"), "rt", encoding="utf-8") as f:
        for line in f:
            m = json.loads(line)
            if m.get("lang") != "en" or m.get("role") != "prompter" or m.get("deleted"):
                continue
            if (m.get("labels") or {}).get("spam", {}).get("value", 0) > 0.5:
                continue
            r = zlib.crc32(m["message_tree_id"].encode()) % 20
            k = "test" if r == 0 else "valid" if r == 1 else "train"
            for para in m["text"].split("\n"):
                t = clean(para)
                # skip code and pasted data: lines with many symbols
                if t and sum(c.isalpha() or c.isspace() for c in t) > 0.8 * len(t):
                    fs[k].write(t + "\n")
    for f in fs.values():
        f.close()


def soda(src, out, limit):
    import pyarrow.parquet as pq
    pf = pq.ParquetFile(os.path.join(src, "soda", "train.parquet"))
    n = 0
    with open(os.path.join(out, "soda.train.txt"), "w", encoding="utf-8") as o:
        for batch in pf.iter_batches(batch_size=20000, columns=["dialogue"]):
            for dlg in batch.column(0).to_pylist():
                for t in dlg:
                    t = clean(t)
                    if t:
                        o.write(t + "\n")
                n += 1
                if n >= limit:
                    return


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    src, out = sys.argv[1], sys.argv[2]
    limit = int(sys.argv[sys.argv.index("--soda") + 1]) if "--soda" in sys.argv else 400000
    os.makedirs(out, exist_ok=True)
    tatoeba(src, out)
    topical(src, out)
    oasst(src, out)
    if os.path.exists(os.path.join(src, "soda", "train.parquet")) and limit > 0:
        soda(src, out, limit)
    for name in sorted(os.listdir(out)):
        p = os.path.join(out, name)
        with open(p, encoding="utf-8") as f:
            lines = words = 0
            for line in f:
                lines += 1
                words += len(line.split())
        print(f"{name:24s} {lines:9d} lines {words:11d} words")


if __name__ == "__main__":
    main()
