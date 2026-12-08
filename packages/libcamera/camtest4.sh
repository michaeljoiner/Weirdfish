#!/bin/sh
PU=${PHONE_USER:-$(id -nu 1000)}   # the phone user (uid 1000)
# camtest4.sh: GPU debayer with the CMA ("reserved") heap, torch on for light; then build deps.
O=/var/tmp/cam; rm -f $O/*.ppm; L=$O/log4.txt; : > $L
lsmod | grep -q qcom_camss || modprobe qcom-camss; sleep 1
T=/sys/class/leds/white:flash-0/brightness
chmod 777 /dev/dma_heap/reserved
echo 40 > $T
for m in gpu cpu; do
  su "$PU" -c "LIBCAMERA_SOFTISP_MODE=$m LIBCAMERA_LOG_LEVELS='*:ERROR' timeout 30 cam -c 1 --capture=60 -s role=viewfinder,width=1600,height=1200,pixelformat=XRGB8888 --metadata --file='$O/$m-#.ppm'" > $O/meta4-$m.txt 2>&1
  echo "== $m (reserved heap, torch) rc=$? $(grep fps $O/meta4-$m.txt | tail -1)" >> $L
  grep -A12 "seq: 000059" $O/meta4-$m.txt | grep -E "Exposure|Gain" >> $L
  ls $O/$m-* | sort | head -n -1 | xargs rm -f
done
echo 0 > $T
grep Cma /proc/meminfo >> $L
echo "== deps $(date +%T)" >> $L
pacman -S --needed --noconfirm base-devel git cmake meson gtest python-jinja python-ply python-pyyaml libevent sdl2 libdrm libtiff libyuv >> $L 2>&1
echo "== end $(date +%T)" >> $L
