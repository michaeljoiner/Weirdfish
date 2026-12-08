# camera-zsl: hardware zero shutter lag

`zslring.c`: keeps the main camera's raw frames from CSID0's RDI0 (`/dev/video2`, `msm_csid0` pad 1 ->
`msm_vfe0_rdi0`) streaming into mmap buffers while the IFE makes the preview from the same sensor stream, and holds
the newest N frames dequeued. `grab N DIR` writes them out for phone-hdrplus. Protocol in the file header.

Build on the phone: `gcc -O2 -Wall -o zslring zslring.c` (no install step yet; the test copy lives in
`/var/tmp/camera1107/zsl/`). camera.mjs uses it with `PHONE_CAMERA_ZSL=hw` (`PHONE_CAMERA_ZSLRING` for the path,
default `/usr/local/bin/zslring`), main camera, libcamera 0.7.2-17.

Measured 2026-11-07/08 (main camera, dark room):
- IFE preview from the 4096x3072 mode at 30 fps, 4 to 5% of a core, with 40 raw frames at 30.03 fps next to it; zslring 1 to 7% of a core; a 6-frame grab (94 MB to /dev/shm) about 100 ms.
- Through camera.mjs on a side server (`hwzside.sh`): isp ife, ring ready, PDAF ready: image, raw ring and phase
  data all from CSID0 at once; stop leaves no ring process and takes the RDI0 link down.
- A merge while both streams ran coincided with a whole-system hang at 23:56 (2026-11-07). Agent 30 traced its GPU
  work to the lock screen starting at the same time (the known lock-screen hang class); the camera test rendered
  nothing. Photos through this path are still to be tested, with the Coordinator's OK.
