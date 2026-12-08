#!/bin/sh
PU=${PHONE_USER:-$(id -nu 1000)}   # the phone user (uid 1000)
# camtest2.sh: libcamera capture as the phone user with the tiny "reserved" CMA heap hidden (root, under the lock).
O=/var/tmp/cam; mkdir -p $O; chmod 777 $O; rm -f $O/frame-*; L=$O/log2.txt; : > $L
say() { echo "== $*" >> $L; }
lsmod | grep -q qcom_camss || modprobe qcom-camss; sleep 1
chmod 600 /dev/dma_heap/reserved
say "1600x1200 x40 $(date +%T)"
su "$PU" -c "LIBCAMERA_LOG_LEVELS='*:WARN,SoftwareIsp:INFO,IPASoft:INFO' timeout 60 cam -c 1 --capture=40 -s role=viewfinder,width=1600,height=1200,pixelformat=XRGB8888 --metadata --file='$O/frame-#.ppm'" > $O/meta2.txt 2>&1
say "rc=$? $(date +%T)"
grep -E "ExposureTime|AnalogueGain|ColourGains|fps|ERROR|rror" $O/meta2.txt | sed -n '1,12p;$p' >> $L
tail -5 $O/meta2.txt >> $L
cd $O; ls frame-* | sort | head -n -1 | grep -v -E "0039|0038|0010|0020" | xargs rm -f
ls -la $O >> $L
sleep 3
say "after cci=$(cat /sys/bus/platform/devices/ac15000.cci/power/runtime_status) titan_top=$(cat /sys/kernel/debug/pm_genpd/titan_top_gdsc/current_state)"
dmesg | grep -iE "stuck|qch|hang|camss.*err" | tail -5 >> $L
say end
