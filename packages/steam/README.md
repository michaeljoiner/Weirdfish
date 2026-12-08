# steam (release image: first-run downloader, no Valve files)

Decision 2026-11-03 (Coordinator; kernel-1103.md): the image ships no Valve files. This package
installs /usr/bin/steam (steam.sh: on first launch it notifies that Steam is Valve software under the Steam
Subscriber Agreement, downloads Valve's launcher tarball and arm64 client from Valve with the sha256 pinned in
PKGBUILD, unpacks steamrtarm64/steam into ~/.local/share/Steam, then starts and restarts the client like omarchy's
wrapper), steam.desktop (Icon=phone-steam) and our icon steam-icon.png; steam-devices carries Valve's MIT udev rules.
omarchy/: the omarchy-pkgs recipe the development phone was built from on 2026-10-15 (MIT). It packs Valve's
arm64 client into the package, so it is kept for reference only. Build: tools/pkgbuild/build-pkg steam.
To move to a newer client: set _client_zip and _client_sha256 from Valve's steam_client_linuxarm64 manifest.
