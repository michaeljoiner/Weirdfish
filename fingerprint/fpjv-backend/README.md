# fpjv-backend

The fingerprint backend for the OnePlus 10T's JIIOV JV0301 sensor. `fpjvd` (rootfs/overlay/usr/local/sbin/fpjvd)
runs it as root and speaks to it over stdin and stdout; the contract is
[phone-seed/docs/FINGERPRINT-BACKEND.md](../../phone-seed/docs/FINGERPRINT-BACKEND.md), the security design is
[phone-seed/docs/SECURITY.md](../../phone-seed/docs/SECURITY.md).

The sensor sits behind Qualcomm's TrustZone. The matching runs inside OnePlus's trusted app (`uff_jv`, with
`uff_spi`), which this program loads and drives through Qualcomm's open source `libqcomtee`. The trusted app is not in
this repository and not in any image: each phone copies its own from its odm partition at first boot
(`tools/firmware/install-firmware`, rows `rootfs/phone-stock/odm/vendor/firmware/uff_*` of
`tools/firmware/manifest.tsv`).

This program was written for the port. It contains no OnePlus or JIIOV code; the command numbers and buffer layouts
it uses were worked out to make the trusted app usable from Linux (interoperability).

| File | What | Licence |
|---|---|---|
| `fpjv-backend.c` | the backend: sensor power and reset, persist read-only, TA load, enroll, verify, list, remove | MIT |
| `fpfs.h` | the QTEE file-system listener (id 0xa): persist served read-only, everything else in a root-only folder | MIT |
| `gpfs.h` | the QTEE GlobalPlatform file listener (id 0x7000) for the TA's encrypted template storage | MIT, wire format after Qualcomm minkipc (BSD-3-Clause-Clear) |
| `fsmsg.h` | wire structs of the 0xa listener, trimmed from Qualcomm minkipc `fs_msg.h` and `cmn.h` | BSD-3-Clause-Clear, Copyright (c) Qualcomm Technologies, Inc. and/or its subsidiaries |

## Build

`rootfs/build-rootfs.sh` builds it into every image. By hand, on the phone (aarch64, `cmake`, `git`, a C compiler and
OpenSSL headers):

```sh
B=/var/tmp/fpbuild; mkdir -p $B && cd $B
git clone -q --depth 1 --branch v1.6 https://github.com/laurencelundblade/QCBOR
cmake -S QCBOR -B QCBOR/build -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=$B/prefix -DBUILD_QCBOR_TEST=OFF
cmake --build QCBOR/build -j4 && cmake --install QCBOR/build
git clone -q https://github.com/qualcomm/quic-teec qt && git -C qt checkout -q 736419e
cmake -S qt -B qt/build -DCMAKE_BUILD_TYPE=Release -DCMAKE_PREFIX_PATH=$B/prefix -DQCBOR_DIR=$B/prefix
cmake --build qt/build -j4
cp <this folder>/* qt/tests/ && cd qt/tests
cc -O1 -Wall -Wextra -I../libqcomtee/include -I. -I$B/prefix/include -o $B/fpjv-backend fpjv-backend.c common.c \
  ../build/libqcomtee/libqcomtee.a $B/prefix/lib/libqcbor.a -lpthread -lcrypto
sudo install -m 0700 -o root -g root $B/fpjv-backend /usr/local/libexec/fpjv-backend
```

## Safety rules it keeps

- The persist partition (the sensor's factory calibration) is mounted read-only and the block device set read-only;
  every write the trusted app asks for there is refused.
- The calibration import command is never sent; if the trusted app reports no calibration, open fails.
- No template, calibration, image or key data is ever logged.
