#!/bin/sh
PU=${PHONE_USER:-$(id -nu 1000)}   # the phone user (uid 1000)
# camtest3.sh: CPU vs GPU debayer, 60 frames each at 1600x1200 (root, under the lock).
O=/var/tmp/cam; rm -f $O/frame-* $O/cpu-* $O/gpu-*; L=$O/log3.txt; : > $L
lsmod | grep -q qcom_camss || modprobe qcom-camss; sleep 1
for m in cpu gpu; do
  su "$PU" -c "LIBCAMERA_SOFTISP_MODE=$m LIBCAMERA_LOG_LEVELS='*:ERROR' timeout 60 cam -c 1 --capture=60 -s role=viewfinder,width=1600,height=1200,pixelformat=XRGB8888 --metadata --file='$O/$m-#.ppm'" > $O/meta3-$m.txt 2>&1
  echo "== $m rc=$? last: $(grep -E 'fps' $O/meta3-$m.txt | tail -1)" >> $L
  grep -A12 "seq: 000059" $O/meta3-$m.txt | grep -E "Exposure|Gain|Black" >> $L
  ls $O/$m-* | sort | head -n -1 | xargs rm -f
done
v4l2-ctl -d $(media-ctl -d /dev/media0 -e "ov08d10 4-0036") -L >> $L 2>&1
ls -la $O >> $L
