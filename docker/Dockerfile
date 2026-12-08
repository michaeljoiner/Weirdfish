# Build environment for the OnePlus 10T (ovaltine) mainline port.
# Native arm64 under colima: no cross toolchain needed.
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential bc bison flex libssl-dev libelf-dev cpio kmod \
      lz4 zstd xz-utils python3 python3-pip git ca-certificates \
      device-tree-compiler busybox-static file rsync \
    && rm -rf /var/lib/apt/lists/*
# AOSP mkbootimg (Ubuntu's package lacks its gki module)
RUN git clone --depth 1 https://android.googlesource.com/platform/system/tools/mkbootimg /opt/mkbootimg \
    && ln -s /opt/mkbootimg/mkbootimg.py /usr/local/bin/mkbootimg \
    && ln -s /opt/mkbootimg/unpack_bootimg.py /usr/local/bin/unpack_bootimg
# AOSP mkdtboimg, for a minimal dtbo when ABL wants one
RUN git clone --depth 1 https://android.googlesource.com/platform/system/libufdt /opt/libufdt \
    && ln -s /opt/libufdt/utils/src/mkdtboimg.py /usr/local/bin/mkdtboimg
WORKDIR /build
