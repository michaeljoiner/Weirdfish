# Agents on Weirdfish

Weirdfish supports running AI coding agents on the device. Agents accept text or voice instructions to modify system
configuration, build apps, change settings, or operate apps via UI automation. Each agent turn creates snapshots so its
changes can be undone.

Agents are **optional**. The shell, built-in apps, camera, Android apps, system updates, offline voice commands,
dictation and text-to-speech operate without an agent. No data is sent to an AI provider until you enable agents and
sign into an account.

<p align="center">
<img src="media/agents.jpg" alt="Agents app showing an Ask anything field with provider Claude Code, model opus and effort Default; recent chats blurred" width="260">
<img src="media/agent-done.jpg" alt="Agent chat showing a request for a Christmas live wallpaper, summary of changes and a green Done row" width="260">
</p>

The second screenshot is from the development phone running this repository's source. The Done row and the "While an
agent works" setting below are newer than the 8.2 release image and are scheduled for the next release
([CHANGELOG.md](../CHANGELOG.md), "Unreleased").

Contents:

1. [Turn agents on](#1-turn-agents-on)
2. [Sign in to a provider](#2-sign-in-to-a-provider)
3. [Ask for something](#3-ask-for-something)
4. [While an agent works: the trust setting](#4-while-an-agent-works-the-trust-setting)
5. [What agents can do](#5-what-agents-can-do)
6. [What agents can't do](#6-what-agents-cant-do)
7. [Undo](#7-undo)
8. [What leaves the phone](#8-what-leaves-the-phone)
9. [Turning it off again](#9-turning-it-off-again)

## 1. Turn agents on

A release image ships with agents **off**: no user-space process can obtain root access without your password. Because
agents require root privileges to install packages, change system settings and modify files outside your home
directory, they operate only after you enable them.

- **During first-boot setup**: available on the "Sign in to an AI" page (skippable).
- **Later**: Settings > Agents > **Turn on agents**, confirmed with your lock screen passcode (or the phone password
  if no passcode is set).

Enabling agents grants the following behaviour, summarised on the confirmation prompt:

- Signed-in agents can install software, change settings and edit system files as root without prompting for your
  password.
- A wrapper (`phone-sudo`) blocks specific high-risk operations: writing raw disks and partitions, modifying
  bootloader and modem storage, deleting snapshots, changing accounts and passwords, rebooting and powering off.
- The system creates a btrfs snapshot before and after each turn so changes can be reverted.
- Agents can be disabled again at any time in the same Settings screen.

`phone-sudo` restricts common destructive commands and reduces mistake and prompt-injection risk; it is not a security
sandbox. Read "Agents and LLM tools can act on the phone" in [SECURITY.md](../SECURITY.md) before enabling agents.

## 2. Sign in to a provider

Each agent is a command-line client running on the phone and authenticating against your own provider account. Sign in
through Settings > Agents or the "Sign in to an AI" page of first-boot setup. Browser-based sign-in opens only the
provider's authentication page and returns to the app upon completion.

| Agent | Account or key required | Sign-in flow |
|---|---|---|
| **OpenCode Go** | Optional key: free models are available without a key; additional models require a key from [opencode.ai/auth](https://opencode.ai/auth) (free account) | Tap **Get a key**, copy the key from the opened page, return and paste it |
| **OpenRouter** (models on openrouter.ai via the OpenCode engine) | API key from [openrouter.ai/keys](https://openrouter.ai/keys) | Tap **Get a key** and paste it. Not yet tested with a live key on a phone |
| **Claude Code** | Claude account | Opens Anthropic sign-in in the browser and returns; if automatic return fails, paste the displayed code |
| **Gemini (Antigravity)** | Google account | Opens Google sign-in in the browser and returns |
| **Codex** | ChatGPT account | Device code flow: tap **Open sign-in** and enter the code, or select **Use another device** to scan a QR code on another device |

**Free models without an API key:** OpenCode Go includes free models (labelled **Free**) without requiring a key. The
available free models change over time; the device displays only those verified at runtime. When a free model reaches
its usage limit, the chat reports the limit and offers model switching or sign-in.

To avoid entering long API keys on the on-screen keyboard, the source tree (not the 8.2 image) includes a pairing sheet
that accepts a key from a computer on the same Wi-Fi or USB link ([CHANGELOG.md](../CHANGELOG.md)).

Multiple providers can be signed in simultaneously and selected per chat. Settings > Agents displays sign-in status.

## 3. Ask for something

- **Agents app**: enter a prompt in "Ask anything", select **Provider**, **Model** and **Effort**, and send. Steps
  stream live in the chat; past sessions appear under history.
- **Home screen search** (swipe up on Home, "Ask"): informational queries return an answer; action requests route to
  the configured agent.
- **Voice**: say "Hey &lt;name&gt;" (the name set during setup, defaulting to "Agent"), long-press the power key, or
  swipe up from a bottom corner. Timers, alarms, app launches and basic settings are parsed locally offline; other
  requests route to the signed-in agent.

Example requests: "Make the status bar clock orange", "Build me a tip calculator app", "Turn on battery saver at
30 percent", "Add a live wallpaper with falling snow", "Open Wikipedia and find the 10T's release date".

UI appearance changes are stored as **mods** separated from the stock shell so system updates remain applicable. Mods
can be listed and toggled in the Mods app ([phone-seed/docs/MODS.md](../phone-seed/docs/MODS.md)).

## 4. While an agent works: the trust setting

Certain agent actions (UI taps in an app, outgoing text messages) can trigger a "Confirm it's you" prompt requiring
your fingerprint or passcode. On the 8.2 image these actions always prompt. In the source tree, behaviour is
configurable in Settings > Privacy > "While an agent works" (also accessible from Settings > Agents and the Agents
app):

| Setting | Behaviour |
|---|---|
| **Don't ask while an agent is working** (default) | Covered actions proceed while the phone is unlocked, a passcode is set, and a user-initiated task is running. The step log records "Allowed without asking" |
| **Ask once every 15 minutes** | One fingerprint or passcode confirmation unlocks a 15-minute window; locking the device ends it |
| **Always ask** | Every covered action prompts, matching 8.2 behaviour |

Individual toggles control: taps and keystrokes in apps (on), outgoing messages (on), and voice assistant actions
following web page or screen reads (off by default to reduce prompt-injection risk).

Some actions **always prompt** regardless of the setting: payments (controls labelled pay, buy, subscribe, transfer,
and similar), revealing or autofilling saved passwords, passkeys, app lock, security settings, mod approval and
automations. Relaxing the setting requires fingerprint or passcode authentication; tightening it does not. Trust
bypass never applies while the phone is locked or when no passcode is configured.

## 5. What agents can do

- **Modify the system UI**: themes, wallpapers, icon styles, home screen, lock screen, quick settings tiles, status
  bar items, gestures and compositor rules. Visual changes are isolated as toggleable mods.
- **Create apps and widgets**: web apps placed on the home screen and verified with the built-in app checker before
  completion; home screen widgets following the widget specification
  ([phone-seed/docs/APPS.md](../phone-seed/docs/APPS.md), [phone-seed/docs/WIDGETS.md](../phone-seed/docs/WIDGETS.md)).
- **Administer the system**: install packages (`pacman`, Flatpak), add systemd services and edit `/etc` files through
  `phone-sudo`.
- **UI automation**: read the screen, tap, type, scroll and navigate back in native apps, Chromium and Android apps. A
  visible pointer marks actions and a **Stop** button halts execution
  ([phone-seed/docs/AGENT-USE.md](../phone-seed/docs/AGENT-USE.md)).
- **Call built-in tools**: query device status, toggle Wi-Fi and Bluetooth, adjust brightness, manage timers, alarms,
  weather, notes, files, photos and notifications through a typed tool server
  ([phone-seed/docs/TOOLS.md](../phone-seed/docs/TOOLS.md)).
- **Read repository instructions**: each agent loads `~/phone/AGENTS.md` ([phone-seed/AGENTS.md](../phone-seed/AGENTS.md))
  and guides in `~/phone/docs/`, enforcing one change per turn, git commits for working changes, and screenshot
  verification for UI edits.

## 6. What agents can't do

- **Start tasks while locked.** No new turn starts while the phone is locked. An in-progress turn continues, but screen
  tools pause until the device is unlocked.
- **Bypass `phone-sudo`.** `phone-sudo` blocks disk and partition tools, bootloader and modem storage writes, guard and
  snapshot management tools, account/password changes, reboot and power-off. Refusals are final.
- **Reboot or power off the device.** Agents must ask the user to perform reboots or shutdowns.
- **Read saved passwords.** No API route exposes saved passwords, passkeys or one-time codes to an agent.
- **Complete payments without confirmation**, regardless of the trust setting.
- **Run local LLMs.** No on-device language model is included; every agent turn and every non-local voice query calls
  the configured cloud provider.
- **Place verified cellular calls.** Cellular calls have not been tested with a SIM on Weirdfish
  ([KNOWN-ISSUES.md](../KNOWN-ISSUES.md)).

## 7. Undo

- **Single turn**: select Undo on the chat's Done row, "Undo last change" in the Agents app menu, or Settings >
  History. Reverts file modifications on `/` and `/home`, settings modified through the phone API, and apps created or
  edited during the turn.
- **Excluded from Undo**: agent sign-ins, Wi-Fi and Bluetooth pairings, caches and logs, in-memory state (running
  processes, brightness, volume), and manual edits to `settings.json`.
- **Single mod**: disable it in the Mods app.
- **Unbootable system**: three consecutive failed boots trigger automatic snapshot rollback; holding Volume Up at
  power-on triggers manual rollback ([docs/INSTALL.md](INSTALL.md), section 12).

Snapshots provide rollback for file and settings changes, not security isolation.

## 8. What leaves the phone

When a signed-in agent runs, your prompt and any data the agent reads to fulfil it (files, notifications, notes, screen
contents) are transmitted to that provider. Voice queries that cannot be handled locally are sent to the configured
provider along with current time, town name (no coordinates) and brief device status unless context sharing is disabled.
Weirdfish's own components send no telemetry, analytics or crash reports, and agent clients run with vendor telemetry
flags disabled where supported. The third-party agent CLIs themselves have not undergone a network audit.

Settings > About > Privacy and AI provides per-category toggles and a local log of data sent to providers.

Do not sign agents into sensitive accounts or store credentials on the phone that an agent should not access.

## 9. Turning it off again

- **Sign out** of a single provider: Settings > Agents, select the provider card.
- **Disable agents completely**: Settings > Agents > **Turn off agents**. This immediately removes the passwordless
  agent sudo rule and stops agent execution until re-enabled. Only the fixed root action list required by core phone
  features (such as system updates) remains ([SECURITY.md](../SECURITY.md)).
