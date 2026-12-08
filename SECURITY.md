# Security

Weirdfish is an experimental operating system for one phone model, built by a very small team, and it has not had an
outside security review. Assume it has security holes we don't know about. This page lists the weak points we do know,
so you can decide what to keep on the phone and what not to.

The detailed threat models (lock screen, passcode, fingerprints, password vault, automations, locked camera) are in
[phone-seed/docs/SECURITY.md](phone-seed/docs/SECURITY.md). This page is the short version for someone deciding
whether to install.

## Reporting a security problem

Please don't open a public issue for a security problem. Report it privately through GitHub's "Report a
vulnerability" button on the repository's
[Security tab](https://github.com/michaeljoiner/Weirdfish/security/advisories/new). Only the maintainer sees it there.

Say what you found, which build you were on (Settings > About, or `uname -a` and `pacman -Q` over SSH), and how to
reproduce it. We will answer as soon as we can, but there is no response-time promise: this is a hobby-scale project.
There is no bug bounty.

## No security update promise

There is no guaranteed update schedule. Arch Linux ARM packages get fixes when you update them from the phone's update
screen, but the kernel, the firmware and the shell come from this project and get fixes when someone writes them. The
Qualcomm and OnePlus firmware on the phone is whatever your own phone had when you extracted it, and it will not get
security patches from OnePlus once you leave Android.

## Known weak points

### The bootloader is unlocked, so there is no verified boot

Installing Weirdfish needs an unlocked bootloader and `vbmeta` with verification turned off. Nothing checks that the
kernel, the initramfs or the root filesystem are the ones you installed. Anyone who has the phone in hand for a few
minutes can put it into fastboot mode and flash or boot other software. Relocking the bootloader is not possible
while Weirdfish is installed (the phone would refuse to boot it).

### Your data is not encrypted

The root filesystem and `/home` are plain btrfs on the phone's flash. The lock screen passcode keeps out a person who
only touches the screen, but it does not protect the data from someone who can read the flash: through fastboot and
a different boot image, through the USB rescue shell of a development image, or by taking the phone apart. The
passcode itself is stored as a yescrypt hash; a 4 or 6 digit passcode falls to an offline search on a PC quickly. A
long passcode with letters helps against that search but not against reading the files directly.

Encrypting `/home` is designed but not built (Phase 3 in
[phone-seed/docs/SECURITY.md](phone-seed/docs/SECURITY.md)).

### Root access over USB: development images versus release images

There are two kinds of image, and the difference matters:

| | Development image | Release image (`RELEASE=1`) |
|---|---|---|
| Passwords | `root` and the user both have the well-known password `ovaltine` | both locked; you choose the user's password on the first-boot screen; root stays locked |
| USB serial console | logs in as root with no password | asks for a login |
| Initramfs (hold Volume Down at power-on) | root shell over USB serial and telnet | none |
| SSH | on, key only, with the project's development key | off unless you built the image with your own key; the owner can turn it on in Settings > Privacy > Diagnostics > SSH (key only, the user's account, needs the passcode or password; images after 8.2) |

Only install a release image built with `RELEASE=1 tools/flash-all` (see [docs/INSTALL.md](docs/INSTALL.md)). A
development image gives anyone with a USB cable full control of the phone. Note that `ROOTFS=... tools/flash-all`
without `RELEASE=1` flashes the development boot image with its USB root shells even if the root filesystem is a
release one.

With SSH on, a key given at build time (`OWNER_SSH_PUBKEY`) is authorised for both the user and `root`
(`PermitRootLogin prohibit-password`), on every network the phone joins, USB and Wi-Fi alike. Whoever has that
private key has root on the phone. A key added later in Settings is authorised for the user only; `sudo` then asks for
the password unless Agents are on.

Release images 8.1 and 8.2 have been built, flashed and booted on the developer's phone (8.2 last on 2026-12-05).
Each row of the release column comes from the build scripts; not every row has been checked on the phone.

### Agents and LLM tools can act on the phone

The home screen is built around AI agents (coding agents and an assistant) that can read and change files, run
commands and drive apps on the phone. They run as your user and, once you turn Agents on, can reach root through
`phone-sudo` without a password (`/etc/sudoers.d/20-phone-agents`). A release image ships without that rule: the
first-boot setup and Settings > Agents install it after a warning, with your passcode or password, and turning Agents
off removes it. `phone-sudo` refuses a list of dangerous commands (writing raw disks,
deleting snapshots, changing passwords, rebooting), but its own documentation says it is a seatbelt against mistakes
and prompt injection, not a sandbox. In practice:

- An agent, or anything that gets an agent to follow its instructions (a web page, an email, a document it reads), can
  do almost anything you can do, root included.
- While Agents are on, any program that runs as your user (an exploited browser, an app you installed outside a
  sandbox) can become root the same way. With Agents off it cannot: what is left without a password is `phone-core`,
  a fixed list of root actions for the phone's own features (install updates and repository packages, measure
  storage, write a bug report, start and stop the Android container, the flashlight). A development image always has
  the agents' rule.
- Agent sessions log in to outside services (Anthropic, OpenAI, Google and others, depending on which you sign in
  to). What you say to an agent, and whatever it reads on the phone to answer you, goes to that provider.
- Every agent action is preceded by a filesystem snapshot that you can undo, and no new agent turn starts while the
  phone is locked. Neither of these is a security boundary.
- "Confirm it's you" before an agent's risky step (a delete, a send, a sign-in, a text) is skipped by default while
  the phone is unlocked, a passcode is set and an agent task you started is running. Settings > Privacy > "While an
  agent works" can change that to asking once every 15 minutes or asking every time. Payments always ask. Password
  reveal and fill, passkeys, security settings, app lock, mods and automations always ask, whatever the setting says,
  and agents never receive saved passwords. Making the setting less strict needs your fingerprint or passcode.
  This is in the source and comes with the next release; on the 8.2 image every such step asks. Details:
  [phone-seed/docs/SECURITY.md](phone-seed/docs/SECURITY.md), "Confirm it's you", decision 8, and
  [docs/AGENTS.md](docs/AGENTS.md).

If you install Weirdfish, don't sign in agents to accounts you can't afford to have misused, and don't keep secrets on
the phone that an agent could read.

### App isolation

- Apps written for the shell (everything under `~/phone/apps`) run in the shell's WebKit with one shared origin and
  as your user. They are not isolated from each other or from your files.
- Flatpak apps from the app store run in Flatpak's own sandbox (bubblewrap). How tight that is depends on the
  permissions each app asks for; an app with `--filesystem=home` can change the shell's code in `~/phone`.
- Android apps run in Waydroid, a LineageOS 20 (Android 13) container. Waydroid shares the kernel with the phone,
  gets its own Android security updates only when the Waydroid images are updated, and does not pass Google's Play
  Integrity checks, so many banking and payment apps refuse to run.
- The local API on `127.0.0.1:7777` needs a per-boot token that sandboxed apps and web pages don't have. Programs
  running as your user outside a sandbox can read it.

### Lock screen limits

The lock screen is a Wayland session lock: while it is up, no app can draw over it or receive input. It holds against
a person with the phone and against sandboxed apps. It does not hold against code already running as your user,
which can talk to the compositor directly. Wrong passcodes cost growing waits (30 seconds after the fifth, up to an
hour from the sixteenth). The wrong-guess counter lives outside the snapshots, so a Volume Up rollback at power-on
does not reset it.

### Firmware and radios

The modem, Wi-Fi, Bluetooth, DSP and GPU firmware are closed Qualcomm and OnePlus code running with access to memory.
The kernel limits what they can reach the same way the stock system does (IOMMU), but nobody on this project has
reviewed that in detail. Emergency calls are refused on purpose, and ordinary phone calls have never been tried with a SIM.

### Things nobody has checked

- A USB or Bluetooth keyboard on a locked phone. Switching virtual terminals reaches no login prompt by design
  (`NAutoVTs=0`), but nobody has tried every key combination with a real keyboard.
- Network exposure: SSH listens on all interfaces when it is on. The other services that listen on the network have not
  been audited for a public release.
- Third-party agent command-line tools installed in the image: their licences and network behaviour have not been
  reviewed for a public image.

## Open security work

What is still missing, in order of how much it matters:

1. **Encryption of `/home`**: designed, not built. Anyone with the phone and a computer can read your files.
2. **Signed kernel updates**: kernel update packages are checked only against their own checksums today
   ([docs/KERNEL-UPDATE.md](docs/KERNEL-UPDATE.md)).
3. **The Agents switch on a release image**: a release image ships without the passwordless `phone-sudo` rule, and
   turning Agents on installs it ("Agents and LLM tools can act on the phone" above). The switch has been tested on
   a computer, not yet on a phone.
4. **The items under "Things nobody has checked"** above.

## Factory reset

Settings > Reset puts `/` and `/home` back to the snapshots taken at first boot and clears Wi-Fi, Bluetooth, logs and
agent logins, then restarts into the first-boot setup. It asks for your passcode or password first. It does not
securely erase the flash: deleted data can stay readable to someone with low-level access until it is overwritten. To
hand the phone to someone else, reflash it (`tools/flash-all` rewrites the whole root partition) or go back to stock
Android ([docs/INSTALL.md](docs/INSTALL.md), "Going back to Android").
