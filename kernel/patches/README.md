# Kernel patches

The build applies these patches in number order on top of the base tree
[japq7s/linux-sm8450-mainline](https://github.com/japq7s/linux-sm8450-mainline), branch `senna-7.3`, commit
`568f67832bd412ad47d8da3e77be9a835aff9986` (Linux 7.3-rc7 with SM8450/SM8475 support). `tools/gpl-source` archives
that exact tree with every release, so the build still works if the base repository changes or disappears.

## Where they come from

As of 2026-11-22 there are 170 patches.

- **Carried from the kernel mailing lists (10).** The Qualcomm camera C-PHY series by David Heidelberg (v9, 9 patches,
  `0023` to `0031`) and one patch by George Neacsu from a later RFC series (`0033`). Each keeps its author, its
  `Signed-off-by` lines and a `Link:` to the posting on lore.kernel.org.
- **Written for this port (the other 160).** SoC support and fixes for SM8450/SM8475 (GPU, display, camera, video,
  audio, power, Wi-Fi), drivers for the 10T's own parts (the BOE RM692E5 panel, haptics, charger, fingerprint,
  touch), and device-specific fixes. About two thirds touch `media` (cameras and video) or `drm` (GPU and display).
  Most `From:` lines name the part of the project that wrote them rather than a person.

## Upstreaming

None of this project's own patches carries a link to an upstream posting, and none has been posted as far as we
know. Most were written to get one phone working and are
not in upstream shape: 146 of the 170 have no `Signed-off-by` line, and some are workarounds for this phone rather
than fixes.

The plan is to sort them into three groups, and record the group and the upstream status of each patch in this file:

1. **Meant for upstream**: general SM8450/SM8475 fixes and the drivers for the 10T's parts. These need a clean-up,
   a `Signed-off-by`, and testing against the current mainline tree before posting.
2. **Port only**: workarounds for this phone or this base tree that upstream would not take.
3. **Drop when upstream catches up**: anything the base tree or mainline fixes in its own way.

That sorting has not been done. If you work on SM8450 or SM8475 upstream and see a patch here that duplicates or
conflicts with work of yours, please open an issue; we would rather carry your version.

## Adding a patch

Give it the next free number and a name in the kernel's usual `subsystem-short-description` form. Patches meant for
upstream follow the kernel's own rules: a clear commit message, a `Signed-off-by` line, and one change per patch.
Kernel work is GPL-2.0-only. More in [CONTRIBUTING.md](../../CONTRIBUTING.md).
