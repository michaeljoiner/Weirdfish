# research

Only the call voice image generator is published from this folder. `calls-acdb/` reads a phone's own audio
calibration database (`parse_acdb.py`), builds the voice graph for mobile calls from it (`gen_voice_image.py`) and
names the module ids from the public AudioReach headers (`ids.json`). `rootfs/build-rootfs.sh` installs it with
`kernel/drafts/calls/gen_stage2b_image.py`, and each phone runs it at boot against its own files. No calibration data
is shipped. Calls have never been tried with a SIM ([docs/SIM-TESTING.md](../docs/SIM-TESTING.md)).
