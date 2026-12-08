# libjxl0.12-compat (shipped as libjxl0.12-compat 0.12.0-1)

libjxl0.12-compat: the three runtime libraries of libjxl 0.12.0-1 (Arch Linux ARM, BSD-3-Clause), repacked
unchanged under their versioned names so they sit next to the repo's libjxl 0.13.

Why: hyprgraphics is held at the phone's 0.5.1-4 (our hyprland links it by soname, see RELEASE_HOLD in
rootfs/build-rootfs.sh) and needs libjxl.so=0.12. The repo moved to libjxl 0.13 on or before 2026-11-20.
Source package: the development phone's package cache, sha256
fb4a1fdfb0fe1e8434578abcd6c6e84d4e89a9bdb2ed44334f0a1a7a94306c45. Drop this when hyprland is rebuilt against
the current libraries.

No code of ours and no build step: the files are copied unchanged out of the Arch Linux ARM package
`libjxl-0.12.0-1-aarch64.pkg.tar.xz` into a package named libjxl0.12-compat (files: usr/lib/libjxl{,_cms,_threads}.so.0.12*
and the licence files). Upstream source: https://github.com/libjxl/libjxl tag v0.12.0 (BSD-3-Clause); recipe: the
Arch Linux `libjxl` PKGBUILD at 0.12.0-1 (https://gitlab.archlinux.org/archlinux/packaging/packages/libjxl).
