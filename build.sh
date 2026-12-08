#!/bin/bash
# SPDX-License-Identifier: MIT
# Build the 10T's slot-B boot images in the ovaltine-build container.
# One heavy job at a time: refuses to start if another build is running.
set -euo pipefail
PORT=$(cd "$(dirname "$0")" && pwd)
if pgrep -f "build-in-container.sh" >/dev/null || pgrep -x xcodebuild >/dev/null; then
  echo "another heavy build is running; not starting" >&2
  exit 3
fi
FW_ARG=()
if [ -n "${INITRAMFS_FIRMWARE:-}" ]; then
  case "$INITRAMFS_FIRMWARE" in
    /port/*) FW_IN="$INITRAMFS_FIRMWARE" ;;
    "$PORT"/*) FW_IN="/port/${INITRAMFS_FIRMWARE#"$PORT"/}" ;;
    *) echo "INITRAMFS_FIRMWARE must be under $PORT (or /port/...)" >&2; exit 2 ;;
  esac
  FW_ARG=(-e "INITRAMFS_FIRMWARE=$FW_IN")
fi
KBUILD_VOL=${KBUILD_VOL:-ovaltine-kbuild}
DOCKER_IMAGE=${DOCKER_IMAGE:-ovaltine-build}
exec "$PORT/tools/mac-heavy" run build -- docker run --rm \
  ${FW_ARG[@]+"${FW_ARG[@]}"} \
  -v "$KBUILD_VOL":/build \
  -v "$PORT":/port \
  "$DOCKER_IMAGE" bash /port/kernel/build-in-container.sh
