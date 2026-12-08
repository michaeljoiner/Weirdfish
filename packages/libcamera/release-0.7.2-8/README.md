# libcamera 0.7.2-8: the recipe of the packages in the image

The image installs libcamera, libcamera-ipa, libcamera-tools and gst-plugin-libcamera 0.7.2-8 (rootfs/pkgs). This folder
is that build's exact recipe: its PKGBUILD's sha256 (1394cdfa...) equals the `pkgbuild_sha256sum` in all four packages'
.BUILDINFO, and the patches 0001-0020 are the ones it applied (byte-identical to ../0001-0020). Build with
`makepkg -s` in this folder on aarch64.

The PKGBUILD one level up (pkgrel 18, patches up to 0033) is newer camera work that the image does not ship yet. When
rootfs/pkgs is rebuilt from it, delete this folder.
