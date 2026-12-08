# camera-pdaf

`pdaf_phase.c` reads the phase-detect autofocus data of the main camera's sensor (IMX766) and prints the phase and its
confidence. `rootfs/build-rootfs.sh` builds it on the image as `/usr/local/bin/pdaf_phase`.
