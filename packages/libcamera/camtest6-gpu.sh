#!/bin/sh
PU=${PHONE_USER:-$(id -nu 1000)}   # the phone user (uid 1000)
# camtest6-gpu.sh: why the GPU (EGL) debayer gives zero frames (work item 163).
# Run as root under the phone lock, camera idle. About 30 s. Output: /var/tmp/cam/log6.txt
# and /var/tmp/cam/g6-*.bin (raw XRGB8888, 1600x1200, stride 6400).
O=/var/tmp/cam; mkdir -p $O; chmod 777 $O; rm -f $O/g6-* $O/gst6-*; L=$O/log6.txt; : > $L
say() { echo "== $*" >> $L; }
lsmod | grep -q qcom_camss || modprobe qcom-camss; sleep 1

say "EGL devices (surfaceless platform, as the phone user)"
su "$PU" -c "eglinfo -B -p surfaceless" >> $L 2>&1 || say "no eglinfo (mesa-utils)"

say "cam, GPU mode, raw files, debug logs"
# eGL logs GL_RENDERER and EGL_EXTENSIONS at Info; Debayer logs a failed dmabuf import at Debug.
# FD_MESA_DEBUG=layout makes freedreno print why an import is refused (pitch, size, modifier).
su "$PU" -c "LIBCAMERA_SOFTISP_MODE=gpu \
  LIBCAMERA_LOG_LEVELS='*:WARN,eGL:DEBUG,Debayer:DEBUG,SoftwareIsp:DEBUG,DmaBufAllocator:DEBUG,SimplePipeline:INFO' \
  EGL_LOG_LEVEL=debug MESA_DEBUG=1 FD_MESA_DEBUG=layout \
  timeout 40 cam -c 1 --capture=20 -s width=1600,height=1200,pixelformat=XRGB8888 --file='$O/g6-#.bin'" > $O/cam6.txt 2>&1
say "rc=$?"
# Shader source dumps are long; keep the lines that matter.
grep -v "Shader source" $O/cam6.txt \
  | grep -iE "EGL_VERSION|EGL_VENDOR|GL_RENDERER|GL_VERSION|dma_buf|eglCreateImage|import|glFrameBuffer|Drawing|debayerGPU|eglMakeCurrent|Compile|Link|pitch|layout|fail|rror|heap|stride|Unsupported|fps" \
  | head -60 >> $L
grep -o "EGL_EXT_image_dma_buf_import[a-z_]*" $O/cam6.txt | sort -u >> $L

say "byte check of the last frame: zero bytes, and alpha (every 4th byte) 0xff count"
F=$(ls $O/g6-*.bin 2>/dev/null | sort | tail -1)
if [ -n "$F" ]; then
  python3 -I - "$F" >> $L 2>&1 <<'EOF'
import sys
b = open(sys.argv[1], 'rb').read()
n = len(b)
nz = n - b.count(0)
alpha = b[3::4]
print(f"{sys.argv[1]}: {n} bytes, nonzero {nz}, alpha=0xff {alpha.count(255)} of {len(alpha)}")
print("first row nonzero:", sum(1 for x in b[:6400] if x), " middle row nonzero:", sum(1 for x in b[n//2:n//2+6400] if x))
EOF
fi
# Reading the result:
#  alpha 0xff everywhere, RGB zero -> the GPU draws; the shader output is black (params: ccm,
#     black level, gains). Look at the Debug lines for ccmUniformDataIn_ and blackLevel.
#  all bytes zero, no GL error in the log -> the CPU reads stale cache lines or the GPU writes
#     elsewhere; patch 0002 (invalidate after glFinish) is the test.
#  partly zero (some rows real) -> cache coherency for sure (0002).
#  "glFrameBufferTexture2D error", "Drawing scene fail" or "debayerGPU failed" -> output import
#     or FBO problem; FD_MESA_DEBUG=layout lines say which.

say "same in GStreamer (its dmabuf memory does DMA_BUF_IOCTL_SYNC on map in recent versions)"
su "$PU" -c "LIBCAMERA_SOFTISP_MODE=gpu LIBCAMERA_LOG_LEVELS='*:ERROR' timeout 30 gst-launch-1.0 -q \
  libcamerasrc ! video/x-raw,width=1600,height=1200,format=BGRx ! identity eos-after=20 ! \
  multifilesink location=$O/gst6-%02d.raw" >> $L 2>&1
say "gst rc=$?"
G=$(ls $O/gst6-*.raw 2>/dev/null | sort | tail -1)
[ -n "$G" ] && python3 -I -c "import sys; b=open(sys.argv[1],'rb').read(); print(sys.argv[1], len(b), 'nonzero', len(b)-b.count(0))" $G >> $L
ls $O/g6-* | sort | head -n -1 | xargs rm -f
say "after cci=$(cat /sys/bus/platform/devices/ac15000.cci/power/runtime_status)"
say end
