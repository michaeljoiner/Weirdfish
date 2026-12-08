#!/bin/bash
PU=${PHONE_USER:-$(id -nu 1000)}   # the phone user (uid 1000)
# SPDX-License-Identifier: MIT
# captune.sh CAM NAME [TUNING.yaml]: capture 24 frames at 1600x1200 with cam (as the phone user),
# keep the last as /var/tmp/camtune/NAME.ppm. With TUNING the simple IPA uses that file
# (LIBCAMERA_SIMPLE_TUNING_FILE), else the installed lookup (uncalibrated.yaml today).
# Run as root under the phone lock. Prints the IPA's tuning-file log line and timings.
set -u
CAM=$1 NAME=$2 TUN=${3:-}
D=/var/tmp/camtune
mkdir -p $D/frames && chown -R "$PU" $D
rm -f $D/frames/*
ENV="LIBCAMERA_LOG_LEVELS=IPAProxy:INFO,Debayer:WARN,*:ERROR"
[ -n "$TUN" ] && ENV="$ENV LIBCAMERA_SIMPLE_TUNING_FILE=$TUN"
su "$PU" -c "env $ENV timeout 30 cam -c $CAM --capture=24 -s width=1600,height=1200,pixelformat=BGR888 --file=$D/frames/f-#.ppm" 2>&1 \
  | grep -E "tuning|Tuning|rror|fps" | head -5
LAST=$(ls -v $D/frames/f-*.ppm 2>/dev/null | tail -1)
[ -n "$LAST" ] && mv "$LAST" $D/$NAME.ppm && echo "saved $D/$NAME.ppm"
rm -f $D/frames/*
