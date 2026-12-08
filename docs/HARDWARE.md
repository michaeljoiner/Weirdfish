# Hardware status: what works on the OnePlus 10T

As of 2026-11-28, release 8.2 (Linux 7.3-rc7 with this project's patches; part measurements from kernel builds 185
to 188). Everything here was measured on one
phone, the North American OnePlus 10T 5G (CPH2417). Other 10T models are not supported.

This page is the short version for someone deciding whether to install. Open faults and their current state are in
[KNOWN-ISSUES.md](../KNOWN-ISSUES.md), which is newer than this page where the two differ.

**Works** means the feature operates as expected in testing on the CPH2417. **Partial** means functional with
documented limitations. **Missing** means not implemented or non-functional. **Untested** means the software is
present but has not been tested with real hardware or a SIM.

## Read this first

- **No emergency calls, and no proven phone calls.** The phone refuses emergency numbers on purpose. Call sound has
  passed a loopback test on a simulated call, but no real call has been made, and no SIM has ever been in the phone
  under Linux. Do not install this on a phone you rely on to call for help.
- **A paused hardware video can freeze the screen.** The display fault first seen on 2026-11-14 was traced to a
  hardware H.264 decode paused mid-stream. Since kernel build 188 a reboot always clears it; recovering without a
  reboot is not done yet.
- **Rare resets.** The phone has restarted by itself a handful of times over six weeks, with no root cause found.
- **Fingerprint unlock.** The first unlock after a boot used to restart the phone; the cause was fixed in kernel
  build 188, and only a few unlocks have been checked since. The reader backend (`fingerprint/fpjv-backend`) is public
  and built into every image since 2026-11-27; it needs the trusted-app files that first boot copies from your phone.
- **Slower charging.** It charges at ordinary USB rates. The 150 W fast charging of the stock system is not there
  and is not planned.

## Screen, touch, graphics

| Part | Status | Notes |
|---|---|---|
| Display | Works, with an open fault | 60 to 120 Hz. See "Read this first" |
| Always-on display | Partial | A dim clock on a black screen. It is hard to read in a bright room: brightness that follows the room light is not done. The phone does not go into deep sleep while it shows |
| Brightness | Works | No automatic boost in direct sunlight yet |
| Touch | Works | A single tap wakes the screen. Waking by touch from deep sleep has not been checked |
| GPU | Works | OpenGL 4.6 and Vulkan 1.4. One GPU power saving state is switched off for stability |
| Hardware video playback | Partial | H.264, HEVC and VP9 play through the hardware decoder in browsers. The built-in Player app uses it too, with gaps in subtitle styling and chapters. AV1 is not supported by the chip |

## Sound

| Part | Status | Notes |
|---|---|---|
| Speakers | Partial | Both speakers play, held 6 dB below full volume because the speaker protection the stock system runs is not there |
| Earpiece | Works | Tested with a tone and in a call-sound loopback on a simulated call, not in a real call |
| Microphones | OK | Both built-in microphones work (top and bottom) and record together. The third input in the stock files (AMIC4) has no mic behind it on this phone |
| USB-C wired headsets | Missing | Analog USB-C earphones are not detected |
| Bluetooth audio | Untested | The software is installed. No headset has been paired |
| Voice wake word | Works | On the charger it keeps the phone out of deep sleep |

## Cameras

| Part | Status | Notes |
|---|---|---|
| Photos, all four cameras | Partial | 12 MP photos with the project's own HDR and night modes. The 50 MP mode of the main camera is not there |
| Autofocus | Partial | Works, takes 1 to 2 seconds. The fast phase-detect focus of the stock system is not there |
| Optical stabilisation | Missing | The lens is held centred |
| Video recording | Partial | 4K at 30 frames per second. No 4K60, no HDR video, no stabilisation |
| Colour | Partial | Tuned indoors on one phone. Daylight colour is not tuned |
| Camera in browsers and other apps | Missing | Only the project's own camera app gets frames |

## Sensors and feedback

| Part | Status | Notes |
|---|---|---|
| Rotation, compass, light, proximity | Works | |
| Gyroscope | Partial | Games can read it. Browsers and the system rotation service cannot yet |
| Vibration | Works | Effects are not tuned to feel like stock |
| Fingerprint reader | Partial | Enrolment is in Settings, and it unlocks from the lock screen and from the always-on display (about 1.5 seconds from touch to unlocked in one measured run). Uses `fingerprint/fpjv-backend` (built into images since 2026-11-27) plus trusted-app files copied from the phone on first boot. Calibration was done on one phone only |

## Wireless and ports

| Part | Status | Notes |
|---|---|---|
| Wi-Fi | Partial | Fast and stable in normal use (Wi-Fi 6, two streams). Roughly one connection in fifteen has been followed by a chip fault; most times it recovers in a few seconds, and once it did not and the phone later restarted. The phone cannot be woken over Wi-Fi |
| Bluetooth | Partial | The radio works and survives sleep. The one device tried so far, a game controller, was found and could not be connected. No headset, speaker or keyboard has been paired. Waking the phone from a Bluetooth device is untested |
| Mobile data | Untested | The modem starts and stops on command, and the phone picks an APN from the SIM's network. No SIM has been in the phone under Linux |
| SMS, MMS | Untested | The Messages app is built for it and was checked with a simulated modem. Never run with a SIM |
| Phone calls | Untested | Since 8.2 the voice path on the audio DSP switches on during a call. It carried sound in a loopback test on a simulated call; whether the modem joins it on a live call is unknown |
| VoLTE | Untested | Groundwork only; never tried on a network |
| Emergency calls | Refused | The phone refuses emergency numbers on purpose. See "Read this first" |
| eSIM | Not possible | This model has none |
| GPS | Partial | Gets a position indoors after a warm start. Outdoor accuracy and time to first fix are not measured |
| NFC | Partial | The chip is detected and scans. Reading a real tag has not been tried. Payments are out of scope |
| USB | Partial | Charging and the link to a computer work. Plugging in a USB stick or keyboard (host mode) is untested |
| DisplayPort, USB 3 | Not possible | The phone's port is USB 2.0 |

## Battery and power

| Part | Status | Notes |
|---|---|---|
| Charging | Partial | Ordinary USB rates. No fast charging |
| Battery percentage | Partial | Can read wrong on a phone whose battery gauge has lost its learned capacity. One full charge and discharge may be needed |
| Sleep | Works | The phone reaches the chip's deepest sleep state with the screen off. Battery life over a full night off the charger has not been measured |
| Waking from sleep | Partial | Power button and alarms wake it. Waking by an incoming message, Wi-Fi or Bluetooth is untested or missing |
| AI accelerator (NPU) | Partial | The Hexagon compute DSP runs test programs from mainline Linux (2026-11-20). Nothing on the phone uses it yet |

## Not on this model

The 10T has no alert slider and no eSIM. Its USB port is USB 2.0, so there is no video output.

## Reporting what you see

This list comes from one phone. If you install on yours, the calibration data, the battery gauge and the cameras
are the parts most likely to behave differently. [INSTALL.md](INSTALL.md) section 14 says which data belongs to
your phone only.
