# Google Camera and Gboard on this phone

Research only. Status 2026-10-17: the keyboard is our own phone-osk (glide, prediction, dictation; docs/KEYBOARD.md), the default at login since 2026-10-17; Stevia was never installed and squeekboard is the fallback (`switch.sh squeekboard`). Status 2026-10-15: and the camera now works through libcamera (docs/CAMERA.md). Waydroid itself works now (docs/ANDROID-APPS.md), but nothing from this file was tried in it. Claims that come from other devices or from forum posts are marked UNVERIFIED. Written 2026-10-15.

## Verdict

Neither app can be ported to a native Linux app: both are closed-source Android apps that sit on Android framework services (Camera2 and the camera HAL, InputMethodService, Play Services), and there is no source to port. Gboard will run inside Waydroid for Android apps, but it cannot type into native Wayland apps. Google Camera cannot realistically run on this phone, because Waydroid has no working camera path and the one working sensor delivers raw Bayer with no ISP. The closest real experience is Stevia (Phosh's keyboard, packaged on Arch Linux ARM, with hunspell word completion and haptics) for typing, and Megapixels with a libmegapixels config for photos, which on this phone now means libcamera's software ISP (the `simple` pipeline handler already supports qcom-camss) and GNOME Snapshot (docs/CAMERA.md).

## 1. Google Camera (GCam, community ports, LMC, BSG)

### Can it be a native Linux app?

No. Google's Pixel camera app is proprietary and closed source. The community builds (BSG, Arnova8G2, LMC and others) are patched copies of Google's APK, not rewrites, so they carry the same licence problem and the same dependencies. Google's own picture quality comes from HDR+ and Night Sight code that runs against Android's Camera2 API, talks to a vendor camera HAL through the camera service, and uses Pixel-specific libraries and per-sensor tuning. None of that exists outside Android. Rewriting it means writing a new app, not porting this one.

### Can it run in Waydroid?

Effectively no, for three separate reasons.

1. Waydroid has no real camera pipeline. I found no official statement of a v4l2 camera HAL in Waydroid. Forum reports say the camera does not work on ARM Linux setups (UNVERIFIED, secondhand) and a Qubes user who tried v4l2loopback plus `persist.waydroid.camera.mode external` still got "no camera device" ([Qubes forum](https://forum.qubes-os.org/t/waydroid-webcam/35839), [Lemmy thread](https://lemmy.uninsane.org/post/599768)). The Ubuntu Touch reports that say the camera works are Halium-based, which uses the Android vendor HAL and kernel, so they do not apply here.
2. GCam wants Camera2 at FULL or LEVEL_3, with manual sensor control, RAW capture and YUV reprocessing. FULL needs HAL 3.2 or later with MANUAL_SENSOR and MANUAL_POST_PROCESSING; RAW is a separate optional capability; LEVEL_3 adds YUV reprocessing and RAW ([AOSP camera versioning](https://source.android.com/devices/camera/versioning), [XDA on HAL3 and GCam ports](https://www.xda-developers.com/android-pie-camera-hal3/)). A Waydroid camera shim would have to fake all of this, per frame, with working 3A (auto exposure, focus, white balance) and ZSL buffers. Nobody has built that.
3. The hardware behind it is raw only. The OV08D10 on CAMSS gives SBGGR10 frames with no ISP, no tuned exposure and gain, and no autofocus. Even a perfect HAL would have to demosaic, denoise and run 3A in software, which is what libcamera's software ISP does natively without Android in the way.

Writing a Waydroid camera HAL on top of libcamera is a research project of its own (UNVERIFIED that anyone has shipped one), and it still would not give GCam the metadata and tuning it expects. Skip it.

### What actually works

Android apps in Waydroid that only need a camera for a quick scan will not work either. Use a native app for photos and QR scanning.

## 2. Gboard

### Can it be a native Linux app?

No. Gboard is closed source and implemented as an Android `InputMethodService` that depends on Android's view system, the text-services APIs, and optionally Google services for voice typing, translation, sticker and emoji kitchen downloads and cloud sync. Porting would mean reimplementing it. Its open ancestor, the AOSP LatinIME keyboard, is open source, and forks such as HeliBoard and OpenBoard carry it forward on Android only.

### Gboard as the keyboard for Android apps in Waydroid

Probably works, with caveats (UNVERIFIED on this phone, based on how Android keyboards work in general):

* Gboard installs as an ordinary APK. Basic typing, prediction and glide typing run on-device and do not require Play Services to start. Voice typing, cloud features and sign-in features want Google services.
* To get the Play Store (and a legal route to the APK) you need the GAPPS image, `waydroid init -s GAPPS -f`, and then Play certification, which means registering the Android ID with Google ([openSUSE guide](https://en.opensuse.org/Mobile:MoreGuides:Waydroid), [PureOS Waydroid docs](https://docs.puri.sm/Software/PureOS/cfg/android/waydroid.html)). The installed image here is the LineageOS 20 vanilla image, so switching means a re-init and losing app data unless backed up. Sideloading the Gboard APK into the vanilla image with `waydroid app install` is the lighter option.
* Enable it inside Android Settings, System, Keyboard (or `adb shell ime enable` and `ime set` against the Waydroid container).
* Waydroid already has its own handling of the host keyboard (physical key events pass through the Wayland surface). An Android IME shows on screen inside the app window. On a phone the on-screen keyboard of the host (squeekboard) can also pop up over Waydroid windows, so expect to have to decide which one wins. Mitigation: turn off Android's "show virtual keyboard" for hardware keyboards if it fights, or keep the host keyboard for Android apps and skip Gboard there entirely.
* HeliBoard (open source, F-Droid, AOSP LatinIME fork, glide typing, themes) is a better fit in the vanilla image: no Google account, no Play certification.

### Gboard as the keyboard for native Wayland apps

Not realistic. A native keyboard has to speak `zwp_input_method_v2` (receive text-input state from the focused client, commit strings and preedit) or the virtual-keyboard protocol. Gboard lives inside the Android container and sees only the text fields of Android apps. A bridge would need to forward Wayland text-input events into Android as a fake focused editor, round-trip surrounding text and cursor, and render a full keyboard window as a layer surface. I found no existing anbox or Waydroid IME bridge. It would also fight with the container's lifecycle (Waydroid is frozen when idle). The latency and focus problems make this a poor target. Treat it as a no.

## 3. Best native alternatives

### Camera

State 2026-10-16: the ultrawide works through libcamera 0.7.2 with the `simple` pipeline handler and its software ISP (CPU debayer, auto exposure and white balance), with no libcamera code changes beyond an OV08D10 sensor helper; PipeWire offers it to apps. No drivers yet for the main, macro or front sensors. The native camera app is GNOME Snapshot, which opens but does not show frames yet. Megapixels is no longer needed for the ultrawide. Current status and commands: docs/CAMERA.md.

| option | what it needs | fit for this phone now |
|---|---|---|
| Megapixels 2.x + libmegapixels | A libmegapixels config (media-ctl links and formats). Captures raw bursts, makes DNG, runs a postprocess script for JPEG ([config docs](https://libmegapixels-12f3eb.pages.debian.net/config.html)). | Not needed any more (libcamera works, row below). Works with a raw-only sensor and needs no libcamera. GTK4, ships 2.0.0-alpha1 and later ([tags](https://gitlab.com/megapixels-org/Megapixels/-/tags/2.0.0-alpha1)). Alpine has 2.1.0 on aarch64. I found no Arch or AUR listing, so expect to build from source (meson). |
| libcamera simple pipeline + softISP | `simple` handler with the CPU software ISP for qcom-camss, then Snapshot or any PipeWire/GStreamer app. | Works on this phone since 2026-10-16 (docs/CAMERA.md). The softISP is enabled only for qcom-camss in the simple handler. A newer dedicated CAMSS pipeline handler (Hans de Goede, v2 posted 2026-07-21, 7 patches, status "New", still depends on the softISP) is not confirmed merged ([patchwork](https://patchwork.libcamera.org/patch/27432/)). It needs a sensor driver with a libcamera camera sensor helper (analog gain model, exposure limits), and a tuning file. The softISP auto-exposure is basic; gain and exposure through V4L2 controls must work first. |
| GNOME Snapshot | libcamera via PipeWire (GTK4, Adwaita). | Same dependency as the row above. Nice UI, but only after the pipeline works. |
| Millipixels | Fork of the old Megapixels 1.x for Librem 5 style pipelines. | Not recommended. Superseded by Megapixels 2. |

Fit on 360 x 804 logical px: Megapixels is designed for phones (portrait, big shutter button, a few settings). Snapshot is adaptive and works on narrow widths, but its controls are fewer.

Notes on the draft config below: libmegapixels documents `BGGR8` and several 10-bit names such as `RGGB10`, and the docs warn that only some formats are fully supported (UNVERIFIED for `BGGR10`). The kernel exposes the sensor as SBGGR10_1X10, so check the exact format string libmegapixels accepts (`BGGR10` or `BGGR10P` if the CSID/VFE writes packed data) before trusting it.

#### Draft libmegapixels config for the OV08D10

File: `/etc/megapixels/config/<model>.conf`, where the model name comes from the device tree compatible string. Entity names are guesses from the graph described in the brief (CSIPHY2, CSID0, VFE0 RDI0) and the X1E/8x16 naming in the upstream example. Verify with `media-ctl -p` first. UNVERIFIED, not run.

```
Version = 1;
Make: "OnePlus";
Model: "10T";

Rear_ultrawide: {
    SensorDriver: "ov08d10";
    BridgeDriver: "qcom-camss";

    Modes: (
    {
      Width: 3280;
      Height: 2460;
      Rate: 30;
      Format: "BGGR10";
      Rotate: 90;

      Pipeline: (
          {Type: "Link", From: "ov08d10", FromPad: 0, To: "msm_csiphy2", ToPad: 0},
          {Type: "Link", From: "msm_csiphy2", FromPad: 1, To: "msm_csid0", ToPad: 0},
          {Type: "Link", From: "msm_csid0", FromPad: 1, To: "msm_vfe0_rdi0", ToPad: 0},
          {Type: "Mode", Entity: "ov08d10"},
          {Type: "Mode", Entity: "msm_csiphy2"},
          {Type: "Mode", Entity: "msm_csid0"},
      );
      },
    );
};
```

Differences from the upstream Xiaomi example: no `msm_ispif0` entity (SM8450 CAMSS has none, going by `STAGE1-NOTES.md`), CSIPHY2, and the sensor name and Rotate value need checking against the physical mount. Because the sensor controls are untuned, also add exposure and gain defaults through a small script or `v4l2-ctl` before launch, otherwise frames may be black or white.

#### Camera path to take

1. Fix the stream-off crash (stage 1 follow-up) so repeated start and stop works. Megapixels opens and closes the stream constantly.
2. Get exposure and gain controls working on OV08D10 and note the useful range. Dump a few frames with `v4l2-ctl --stream-mmap --stream-to` and check them with dcraw or a small Python script to confirm the Bayer order and black level.
3. Build `libdng`, `libmegapixels` and Megapixels 2.x from source on the phone (meson, aarch64) or write a PKGBUILD into the phone package set. Put the config above in place and run `megapixels` from a terminal first to read errors.
4. Edit `postprocess.sh` to a pipeline that works on 10-bit DNG (dcraw_emu from libraw plus ImageMagick, or a short Python script using numpy for demosaic, white balance and gamma).
5. In parallel, track the libcamera CAMSS handler and softISP. When the main IMX766 and front sensors get drivers, libcamera is the path that scales to several sensors, autoexposure and a PipeWire camera for video calls and browsers. Megapixels is the stopgap that works with what exists now.
6. Do not spend time on GCam or the Waydroid camera.

### Keyboard

| keyboard | prediction | swipe | haptics | theming | Hyprland | packaging (ALARM aarch64) |
|---|---|---|---|---|---|---|
| squeekboard (fallback) | none built in | no | via feedbackd in some builds | GTK3 CSS (our `keyboard-theme`) | works with `zwp_input_method_v2` and virtual-keyboard | 1.43.1, `[extra]` ([page](https://archlinuxarm.org/packages/aarch64/squeekboard)) |
| Stevia (Phosh OSK, formerly phosh-osk-stub) | word completion; hunspell (dependency in ALARM package), presage optional and flagged experimental upstream for some GTK4 apps, per [Debian manpage](https://dyn.manpages.debian.org/testing/phosh-osk-stub/phosh-osk-stub.1) | optional, through swipeGuess (supported since phosh-osk-stub 0.28.0, per [swipeGuess](https://git.zachdecook.com/swipeGuess)) | feedbackd (listed dependency) | GTK3 CSS (gtk3 dependency, libhandy), 30+ layouts, emoji, long-press accents per upstream metadata | uses the same Wayland input-method protocols; Hyprland support UNVERIFIED on this phone | stevia 0.58.0-1 in `[extra]` aarch64 ([ALARM](https://archlinuxarm.org/packages/aarch64/stevia)), Arch x86_64 0.57 in testing ([Arch](https://archlinux.org/packages/extra-testing/x86_64/stevia/)). Conflicts with squeekboard per the AUR listing. Note it is GTK3, not GTK4. |
| wvkbd | none built in | output mode for swipeGuess | no | compile-time colors | wlroots-only virtual keyboard; reports on Hyprland say layouts lack modifier keys ([wvkbd](https://github.com/proycon/wvkbd)) | AUR |
| Maliit | plugin-based prediction (UNVERIFIED) | yes in some plugins (UNVERIFIED) | via plugins | QML styles | built for KDE and X11 first; Wayland support depends on the compositor (UNVERIFIED) | not checked |

The closest thing to Gboard from the native side is Stevia with hunspell completion, plus swipeGuess if swipe is wanted. It is a successor to the keyboard Phosh phones use, and it ships on ALARM.

#### Keyboard path to take

1. Confirm Hyprland offers `zwp_input_method_v2` and `zwp_virtual_keyboard_manager_v1` (`wayland-info` on the phone), and check that squeekboard pops up in a text field the way the current setup expects.
2. `pacman -S stevia` (remove squeekboard first, they conflict), launch it through the same autostart the shell uses for squeekboard, and try it in a few GTK, Qt and browser fields.
3. Extend `bin/keyboard-theme` to write the same palette into Stevia's GTK3 CSS (the phone already themes squeekboard through `~/.config/gtk-3.0/gtk.css`, so most of that carries over, but class names differ and need to be read from Stevia's source or inspected with `GTK_DEBUG=interactive`).
4. Install hunspell dictionaries (`hunspell-en_us` and others) and enable completion in Stevia's dconf settings. Add swipeGuess later if the owner wants swipe typing.
5. Keep squeekboard installed but disabled as a fallback until Stevia has survived a week of use.
6. For Android apps in Waydroid, try HeliBoard (APK sideload) as the Android keyboard. It has glide typing, themes and runs without Google services. Install Gboard only if the owner insists, and only after the GAPPS decision above.

## Sources

* Waydroid camera: https://forum.qubes-os.org/t/waydroid-webcam/35839, https://lemmy.uninsane.org/post/599768
* Waydroid GAPPS: https://en.opensuse.org/Mobile:MoreGuides:Waydroid, https://docs.puri.sm/Software/PureOS/cfg/android/waydroid.html
* Camera2 levels: https://source.android.com/devices/camera/versioning, https://www.xda-developers.com/android-pie-camera-hal3/
* libcamera CAMSS handler: https://patchwork.libcamera.org/patch/27432/, https://patchwork.libcamera.org/patch/26512/
* libmegapixels config: https://libmegapixels-12f3eb.pages.debian.net/config.html
* Megapixels 2.0.0-alpha1: https://gitlab.com/megapixels-org/Megapixels/-/tags/2.0.0-alpha1
* Stevia: https://gitlab.gnome.org/World/Phosh/stevia, https://archlinuxarm.org/packages/aarch64/stevia, https://archlinux.org/packages/extra-testing/x86_64/stevia/
* phosh-osk-stub manpage: https://dyn.manpages.debian.org/testing/phosh-osk-stub/phosh-osk-stub.1
* swipeGuess: https://git.zachdecook.com/swipeGuess
* wvkbd: https://github.com/proycon/wvkbd
* squeekboard on ALARM: https://archlinuxarm.org/packages/aarch64/squeekboard
