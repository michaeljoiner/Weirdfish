## What and why

<!-- What this changes, and the problem it solves. Link an issue if there is one. -->

## How it was tested

<!-- Tick one. All three are fine, as long as it is clear which. -->

- [ ] On a phone. Model: <!-- e.g. CPH2417 --> Kernel build (`uname -v`): <!-- ... -->
- [ ] Built only, not run on a phone
- [ ] Not tested

<!-- What you ran or looked at, and what you saw. Anything not run on a phone is UNTESTED in the docs too. -->

## Checklist

- [ ] `tools/release/public-tree --scan` reports 0 blocking
- [ ] No IMEI, serial numbers, hardware addresses, firmware, partition images or personal screenshots in the diff
- [ ] New top-level files or folders are added to `tools/release/public-allow.txt`
- [ ] New files of this project's own carry an SPDX line; kernel patches carry `Signed-off-by`
- [ ] Docs changed where behaviour changed (KNOWN-ISSUES.md, docs/HARDWARE.md, docs/INSTALL.md)
