# iPhone apps on this phone

Research only. Status 2026-10-17, updated 2026-11-04 (r/hackios, section 0): nothing from this file was tried on the phone. Android apps run through Waydroid (docs/ANDROID-APPS.md) and web apps run in Chromium (docs/BROWSER.md). Claims from other devices or single sources are marked UNVERIFIED. Written 2026-10-17. 

## 0. Update 2026-11-04: r/hackios and "iOS on Android phones"

The owner asked what r/hackios is, and whether a Waydroid-like iOS sub-OS could run iPhone apps here. Read only: no
firmware, IPA or decryption step was used. Reddit itself could not be fetched, so this is from the project pages, their
repositories and the press. Everything a project says about itself is its own claim; nobody here ran any of it.

### What r/hackios is

A "Hackintosh for phones" community that formed in mid-October 2026. Its projects build Apple's open-source XNU
kernel for Snapdragon phones, write drivers for the phone's hardware, and run the unmodified iOS system files from an
Apple firmware file (IPSW) that each user downloads from Apple. On the phone nothing is emulated: the phone boots
XNU instead of Linux. These are separate boots, not apps or containers.

| project | device (SoC) | iOS | what works (project's claim) | what doesn't |
|---|---|---|---|---|
| ios-sweet (dipa-studio, MIT, code public) | Redmi Note 10 Pro (SM7150) | 16.7.16 (iPhone X files) | lock and home screen, Control Center, Settings, touch, buttons, UFS storage; 6 of 8 cores | Wi-Fi, Bluetooth, cellular, audio, camera, sensors, GPU (CPU draws at about 20 to 30 fps), leaving an app; first boot about 4 min |
| HackiOS (OOSexGang; APSL 2.0 + MIT) | POCO X5 Pro (SC7280 family), also in QEMU | 16.5 | runs from RAM, Android stays; Metal on the Adreno 642L, swipes 90 to 115 fps (UNVERIFIED); camera, Wi-Fi and sound on hackiosx.dev (UNVERIFIED) | Apple ID, App Store, iCloud, activation; cellular, Bluetooth, charging; a session times out back to the loader |
| UniXNU (BSD-2-Clause-Patent) | Xiaomi Pad 6S Pro (SM8550, Adreno 740), UEFI | iPadOS 17.7.11 | display, touch, UFS, GPU compositing: a native XNU Adreno 740 kernel driver plus Metal translated to Vulkan (metal2vulkan) and run on Mesa's Turnip | Wi-Fi, Bluetooth, audio, camera, USB, sensors, battery, suspend; one device |
| community ports | Pixel, Pixel 4, Pixel 6a, Redmi Note 12, POCO M8, LG V60, Nothing Phone (3a), Galaxy S7 | 16.x | mostly ios-sweet based (UNVERIFIED each) | as above |

All of them: no App Store, no Apple ID, no FairPlay (the Secure Enclave and Apple's app decryption are missing), and the
security model is switched off (permissive code signing and sandbox, stub keystore, no data protection). The
projects say "research, not a daily driver" and "put nothing personal on it". No report found of a third-party App Store
app running on any of them. A Hacker News thread notes the HackiOS project also sells a community crypto token, and
that downloads claiming to be HackiOS are fakes; treat binaries from these circles with suspicion. No Apple DMCA action
against them was found as of 2026-11-04 (UNVERIFIED that none exists).

### Other projects that are new or changed since 2026-10-17

* darwin-vm (jprx, MIT): a QEMU fork that boots iOS 26.6 and 27.0 kernels for virtual iPhone 12 to 17, to a root shell
  over serial. No screen, GPU, SpringBoard or apps by design; a kernel research tool. Setup needs a Mac.
* Inferno (ChefKiss, formerly QEMUAppleSilicon): iPhone 11 on iOS 14 in QEMU. Reports of SpringBoard and of iOS 18
  working internally are secondhand (UNVERIFIED). Software rendering.
* ios-qemu (lgrachov): iOS 16 userland in a QEMU VM with Apple's hardware virtualization, so Apple Silicon only.
* ios-android-runtime (Kreijstal, MIT): a Wine-like idea. It's a Mach-O loader with its own Objective-C runtime,
  Foundation and a UIKit subset over Android's OpenGL ES, forked from an Infinity Blade 2/3 emulator. It targets
  unencrypted apps only, and no general app has run yet: its Hello World hasn't launched.
* OpenUIKit (stupid-uikit): a UIKit reimplementation for Linux that builds open-source iOS app source code. It can't run
  App Store binaries. Of 20 apps measured, 1 compiled.
* touchHLE 0.3.0 (reported 2026-10-01, UNVERIFIED): adds iOS 4.0 and iPad apps. Still 32-bit only, old games.

### Could this phone get a Waydroid-like iOS sub-OS?

No. The reasons are concrete:

1. Waydroid works because Android runs on the Linux kernel, so a container can share it. iOS userland needs the XNU
   kernel: Mach messaging, IOKit, Apple's syscalls. A container on Linux would need a full XNU and iOS-framework
   translation layer. Darling, the closest attempt, targets macOS command-line software after years of work, and
   has no UIKit.
2. A virtual machine needs hardware virtualization. On this phone Linux runs under Qualcomm's Gunyah hypervisor: the
   kernel has no KVM (`CONFIG_VIRTUALIZATION` off, no `/dev/kvm`, checked 2026-11-04). So a VM could only be QEMU in
   pure software emulation, many times slower than native (no measurement here; UNVERIFIED by how much), with no GPU,
   on top of the open projects that so far reach a root shell (darwin-vm) or an iOS 14 home screen (Inferno).
3. A native iOS boot in the r/hackios style is a separate OS, not a sub-OS. It would need, on SM8475: an XNU port and
   loader, drivers for the UFS, the RM692E5 panel over DSI, the touch controller and buttons, a Metal path for the
   Adreno 730 (UniXNU's driver is for the A740, a different GPU), and a pet for the Gunyah watchdog (without it the
   phone resets within minutes; Linux needed patches for that). That's months of work, and the best existing result
   is a home screen without Wi-Fi.
4. Even with iOS running, App Store apps don't install. They're FairPlay-encrypted and tied to an Apple Account and to
   Apple's Secure Enclave, and none of these projects has that. Decrypted IPAs are out of scope here, both legally and
   by policy.
5. Licence: Apple's iOS 18 software licence, section 2(a), grants use "on a single Apple-branded Device". Section 2(d)
   forbids copying, decompiling, reverse engineering, decrypting or modifying the software, except where the law or
   open-source terms allow it. Running Apple's iOS files on this phone is outside that grant. XNU's own source is APSL
   2.0 and may be built; the iOS system files are not.

Performance ceiling, if someone did it anyway: CPU-drawn iOS at about 20 to 30 fps, as on ios-sweet. With a Metal
driver, near-native UI (HackiOS claims 90 to 115 fps on a weaker Adreno; UNVERIFIED). No Wi-Fi or App Store either way.

### Recommendation (2026-11-04)

Unchanged. For apps, use the service's web app, its Android app in Waydroid, or the Mac stream (sections 3 and 4).
Don't start an iOS sub-OS or dual boot on this phone. Worth watching, with no work planned: UniXNU, because Metal over
Turnip on a native Adreno driver is the only GPU path that could someday apply to the Adreno 730 family, and because
its UEFI approach is the closest to a reusable base. Revisit only if a project gets Wi-Fi plus third-party apps
running on a Snapdragon 8-class phone and Apple tolerates it.

## Verdict

iPhone apps cannot run natively on this phone. Modern iOS apps are closed 64-bit arm64 binaries built on Apple's UIKit and Metal, and no Linux project reimplements them. The routes that work are indirect: use the service's web app or its Android app, or stream the owner's Apple Silicon Mac mini, which runs many iPhone apps from the Mac App Store, to the phone with Sunshine and Moonlight. The emulators (touchHLE, QEMU iPhone projects) and Corellium are not useful for this.

## 1. Emulators and translation layers

* touchHLE: runs 32-bit apps for iPhone OS 2.x, 3.x and iOS 4.0.x only, mostly games, and most apps from that era do not work. AArch64 Linux is "probably works, build it yourself" (UNVERIFIED on this phone). Needs a decrypted app the owner legally holds. Not useful for current apps. ([repo](https://github.com/touchHLE/touchHLE))
* Darling: runs macOS command-line software on Linux, GUI partly. It targets macOS, not iOS, has no UIKit, and arm64 Linux support is UNVERIFIED (one secondhand source says x86_64 only). Needs a kernel module. No. ([repo](https://github.com/darlinghq/darling))
* QEMU iPhone emulators (qemu-t8030, ChefKiss Inferno): boot iOS 14 from firmware the user supplies, for security research, with software rendering. Slow, no usable touch UI, no App Store, a likely EULA breach. No. ([Apple Wiki](https://theapplewiki.com/wiki/QEMUAppleSilicon), [eShard](https://www.eshard.com/blog/emulating-ios-14-with-qemu))
* ipasim: Windows only, stale. Nothing newer for Linux turned up in 2026 searches (UNVERIFIED that none exists).

## 2. Virtualization

Corellium runs real iOS in the cloud for researchers. It is paid (2021 individual plans were about $99 to $295 a month, current price UNVERIFIED), account vetted, and aimed at testing. No free equivalent found. Not a consumer route. ([iMore](https://imore.com/corellium-launches-individual-accounts-its-ios-virtualization-tool))

## 3. Remote use of iPhone apps on Apple hardware

### Mac mini streamed to the phone

Apple Silicon Macs run iPhone and iPad apps from the Mac App Store. Developers can opt out, and many large ones did (2020 reports: Google apps, Instagram, WhatsApp, Snapchat; no current list found). Check each app in the Mac App Store on the Mac first. Camera, motion, push and cellular features may not work.

| route | notes |
|---|---|
| Sunshine on Mac + Moonlight on the phone | Sunshine has a macOS build (DMG or `brew install sunshine`) but calls it experimental: no gamepads, Command not forwarded, native audio needs macOS 14+. moonlight-qt has generic arm64 Debian packages, Flatpak and AppImage, and 10-point multitouch with Sunshine hosts. Best first try. Latency not measured (UNVERIFIED). |
| macOS Screen Sharing (VNC) | Built in. Enable Screen Sharing and allow VNC viewers with a password, with Remote Management off. Any VNC viewer works. Higher lag than Moonlight. |
| RustDesk | Apple Silicon host build exists. Linux arm64 client availability UNVERIFIED. |
| Parsec | UNVERIFIED, not checked. |

Touch becomes a mouse: tap is click, swipe is drag, pinch and multi-finger gestures mostly do not work. iPhone apps open in a phone-shaped portrait window on the Mac. The Mac must stay on and logged in, and a headless Mac mini needs a dummy display (UNVERIFIED for portrait custom sizes). No phone push notifications, camera, microphone or sensors pass through. Away from home needs a VPN, not an open port. ([Sunshine docs](https://docs.lizardbyte.dev/projects/sunshine/latest/md_docs_2getting__started.html), [moonlight-qt](https://github.com/moonlight-stream/moonlight-qt), [Apple VNC](https://support.apple.com/guide/mac-help/turn-screen-sharing-on-or-off-mh11848/mac))

### Mirroring a real iPhone

* UxPlay is an AirPlay mirror receiver for Linux. It is view only: I found no input path back to the iPhone. Video DRM does not show. ([repo](https://github.com/FDH2/UxPlay))
* macOS iPhone Mirroring gives real input but needs macOS 15+, iOS 18+, the same Apple Account, the iPhone locked and near the Mac, and is not available in the EU or remotely. Relaying it through a Moonlight stream is possible in principle (UNVERIFIED) but stacks two streams. ([Apple](https://support.apple.com/en-us/120421))

## 4. Same service, other form

* Web app or PWA in Chromium (notifications work, docs/BROWSER.md). Best default.
* Android app in Waydroid (docs/ANDROID-APPS.md). Apps that need Play Integrity may refuse to run.

## 5. Legal and ToS

* Apple's licences tie its system software to Apple hardware, and courts have upheld such terms (Apple v. Pystar). Booting Apple firmware under QEMU on non-Apple hardware is a likely EULA breach. Exact current iOS licence wording not retrieved (UNVERIFIED).
* iOS apps ship as encrypted IPAs tied to an Apple Account. Emulators need decrypted binaries. This doc gives no steps for getting or decrypting IPAs; doing so is a terms breach and spreading them is infringement.
* Clearly fine: web versions, Android versions obtained legitimately, iPhone apps from the Mac App Store on the owner's own Mac, streaming the owner's own Mac to the owner's own devices, mirroring the owner's own iPhone to a receiver.

## Recommended path

1. List the apps wanted. For each, look for a web app or PWA, then an Android app for Waydroid.
2. For the rest, confirm they are in the Mac App Store on the M4 mini, then install Sunshine on the Mac (grant Screen Recording, Accessibility, Microphone) and Moonlight on the phone, pair by PIN, and test one app on home Wi-Fi.
3. If Sunshine on macOS misbehaves, fall back to macOS Screen Sharing over VNC.
4. Skip touchHLE, Darling, QEMU and Corellium.

Needs the owner: the app list, an Apple Account on the Mac, the Mac left on, a decision on VPN for use away from home.

## Sources

* touchHLE: https://github.com/touchHLE/touchHLE
* Darling: https://github.com/darlinghq/darling
* QEMU iPhone: https://theapplewiki.com/wiki/QEMUAppleSilicon , https://www.eshard.com/blog/emulating-ios-14-with-qemu , https://wiki.nixos.org/wiki/IOS_Emulation
* Corellium: https://imore.com/corellium-launches-individual-accounts-its-ios-virtualization-tool , https://www.engadget.com/apple-loss-lawsuit-corellium-120347028.html
* Sunshine and Moonlight: https://docs.lizardbyte.dev/projects/sunshine/latest/md_docs_2getting__started.html , https://github.com/moonlight-stream/moonlight-qt
* Mac VNC: https://support.apple.com/guide/mac-help/turn-screen-sharing-on-or-off-mh11848/mac
* UxPlay: https://github.com/FDH2/UxPlay
* iPhone Mirroring: https://support.apple.com/en-us/120421
* Mac App Store opt-outs: https://www.iphoneincanada.ca/2020/11/10/apple-silicon-apps/
* Pystar: https://lewitthackman.com/?p=5247

### Sources added 2026-11-04

* hackiosx.dev (project overview): https://hackiosx.dev/
* ios-sweet: https://github.com/dipa-studio/ios-sweet
* HackiOS: https://github.com/oosexgang/hackios-xnu-kernel , Hacker News thread: https://news.ycombinator.com/item?id=50196718
* UniXNU: https://github.com/UniXNU/UniXNU , https://github.com/UniXNU/UniXNU-sheng , analysis: https://pbxscience.com/ipados-boots-on-a-xiaomi-tablet-with-a-native-metal-gpu-driver-what-unixnu-has-actually-proven/
* Press: https://decrypt.co/381351/hackers-running-apple-ios-android-phones (2026-10-19), https://www.androidauthority.com/ios-on-android-phones-3726001/ (not read in full)
* darwin-vm: https://github.com/jprx/darwin-vm ; ios-qemu: https://github.com/lgrachov/ios-qemu ; Inferno: https://theapplewiki.com/wiki/QEMUAppleSilicon
* ios-android-runtime: https://github.com/Kreijstal/ios-android-runtime ; OpenUIKit fork: https://github.com/stephancill/stupid-uikit ; Darling: https://www.darlinghq.org/
* touchHLE: https://en.wikipedia.org/wiki/TouchHLE
* Apple iOS 18 and iPadOS 18 software licence, sections 2(a) and 2(d): https://www.apple.com/legal/sla/docs/iOS18_iPadOS18.pdf
