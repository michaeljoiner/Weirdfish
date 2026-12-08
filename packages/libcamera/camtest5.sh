#!/bin/sh
PU=${PHONE_USER:-$(id -nu 1000)}   # the phone user (uid 1000)
# camtest5.sh: install our libcamera 0.7.2-4.1, pin it, check AGC with the OV08D10 helper.
O=/var/tmp/cam; rm -f $O/*.ppm; L=$O/log5.txt; : > $L
cd /var/tmp/libcamera-build && pacman -U --noconfirm libcamera-0.7.2-4.1-aarch64.pkg.tar.xz libcamera-ipa-0.7.2-4.1-aarch64.pkg.tar.xz libcamera-tools-0.7.2-4.1-aarch64.pkg.tar.xz gst-plugin-libcamera-0.7.2-4.1-aarch64.pkg.tar.xz 2>&1 | tail -3 >> $L
grep -q "IgnorePkg.*libcamera" /etc/pacman.conf || sed -i 's/^IgnorePkg   = angelfish$/IgnorePkg   = angelfish libcamera libcamera-ipa libcamera-tools gst-plugin-libcamera/' /etc/pacman.conf
grep -n "^IgnorePkg" /etc/pacman.conf >> $L
pacman -Q libcamera libcamera-ipa >> $L
lsmod | grep -q qcom_camss || modprobe qcom-camss; sleep 1
su "$PU" -c "export XDG_RUNTIME_DIR=/run/user/1000 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus; systemctl --user restart wireplumber"; sleep 2
su "$PU" -c "LIBCAMERA_LOG_LEVELS='*:ERROR,IPASoft:INFO' timeout 30 cam -c 1 --capture=45 -s role=viewfinder,width=1600,height=1200,pixelformat=XRGB8888 --metadata --file='$O/agc-#.ppm'" > $O/meta5.txt 2>&1
echo "rc=$?" >> $L
grep -E "IPASoft|helper" $O/meta5.txt | head -3 >> $L
for s in 000000 000010 000020 000044; do echo "seq $s: $(grep -A12 "seq: $s" $O/meta5.txt | grep -E "ExposureTime|AnalogueGain" | tr -d '\t' | tr '\n' ' ')" >> $L; done
ls $O/agc-* | sort | head -n -1 | xargs rm -f
sleep 2; echo "after cci=$(cat /sys/bus/platform/devices/ac15000.cci/power/runtime_status) titan_top=$(cat /sys/kernel/debug/pm_genpd/titan_top_gdsc/current_state)" >> $L
cat $L
