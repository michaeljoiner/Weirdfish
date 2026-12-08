#!/bin/sh
# camtest1.sh: first libcamera test on the 10T (run as root, under the phone lock).
# Installs the stock Arch libcamera packages, loads camss, lists cameras, captures 5 frames.
# Output: /var/tmp/cam/ (log.txt, frame-*.ppm).
O=/var/tmp/cam; mkdir -p $O; rm -f $O/frame-*; L=$O/log.txt; : > $L
say() { echo "== $*" >> $L; }
say "install $(date +%T)"
pacman -S --needed --noconfirm libcamera libcamera-ipa libcamera-tools gst-plugin-libcamera pipewire-libcamera snapshot >> $L 2>&1
say "modprobe $(date +%T)"
lsmod | grep -q qcom_camss || modprobe qcom-camss >> $L 2>&1; sleep 2
cat /sys/module/qcom_camss/parameters/clk_park /sys/module/qcom_camss/parameters/cpas_ops >> $L 2>&1
say "media graph"
media-ctl -d /dev/media0 -p 2>&1 | grep -E "entity|device node|^\s+\[fmt" | head -80 >> $L
S=$(media-ctl -d /dev/media0 -e "ov08d10 4-0036")
say "sensor subdev $S controls"
v4l2-ctl -d $S -L >> $L 2>&1
v4l2-ctl -d $S --list-subdev-framesizes pad=0,code=0x300e >> $L 2>&1
say "cam -l $(date +%T)"
timeout 30 cam -l >> $L 2>&1
say "cam -I"
timeout 30 cam -c 1 -I >> $L 2>&1
say "capture $(date +%T)"
LIBCAMERA_LOG_LEVELS="*:INFO" timeout 60 cam -c 1 --capture=10 -s role=viewfinder,pixelformat=BGR888 --file="$O/frame-#.ppm" >> $L 2>&1
say "capture rc=$? $(date +%T)"
ls -la $O >> $L
i=0; while [ $i -lt 20 ]; do sleep 1; i=$((i+1)); [ "$(cat /sys/bus/platform/devices/ac15000.cci/power/runtime_status)" = suspended ] && break; done
mountpoint -q /sys/kernel/debug || mount -t debugfs none /sys/kernel/debug
say "after +${i}s cci=$(cat /sys/bus/platform/devices/ac15000.cci/power/runtime_status) titan_top=$(cat /sys/kernel/debug/pm_genpd/titan_top_gdsc/current_state)"
dmesg | grep -iE "camss|ov08d10|stuck|qch" | tail -15 >> $L
say end
