# Agents on Weirdfish

Weirdfish can run AI coding agents on the phone itself. You ask one, by typing or by voice, to change the phone,
build an app, fix a setting, or use an app for you, and it does the work in front of you. Every turn it takes can be
undone.

Agents are **optional**. The phone, its apps, the camera, Android apps, updates, offline voice commands, dictation and
the spoken voices all work without one. Nothing talks to an AI service until you sign in to one yourself.

<p align="center">
<img src="media/agents.jpg" alt="The Agents app: an Ask anything box with provider Claude Code, model opus and effort Default; the list of recent chats is blurred" width="260">
<img src="media/agent-done.jpg" alt="An agent chat: the request for a Christmas live wallpaper, the agent's summary of what it did, and a green Done row" width="260">
</p>

The second picture is from the development phone, which runs the source in this repository. The Done row and
the "While an agent works" setting below are newer than the 8.2 image; they come with the next release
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

A release image starts with agents **off**: nothing on the phone can act as root without your password. Agents need
root to do their job (install software, change system settings, edit files outside your home folder), so they work
only once you turn them on.

- **During first-boot setup**: the "Sign in to an AI" page offers it. You can skip it and come back later.
- **Later**: Settings > Agents > **Turn on agents**, then enter your lock screen passcode (or the phone's password if
  you set no passcode).

The phone says what that means before you confirm:

- An agent you sign in to can install software, change settings and edit system files as root, without asking for
  your password.
- A guard (`phone-sudo`) refuses the worst commands: writing raw disks and partitions, the bootloader and modem
  storage, deleting snapshots, changing accounts and passwords, rebooting and powering off.
- The phone takes a snapshot before and after every turn, so you can put a turn's changes back.
- You can turn it off again at any time, in the same place.

The guard is a seatbelt against mistakes and prompt injection, not a sandbox. Read "Agents and LLM tools can act on
the phone" in [SECURITY.md](../SECURITY.md) before you turn agents on.

## 2. Sign in to a provider

Each agent is a command-line program that runs on the phone and signs in to an account of yours. Sign in from
Settings > Agents, or from the "Sign in to an AI" page of first-boot setup. Sign-in happens in place: only the
provider's own sign-in page opens in the browser, and the phone comes back by itself when it is done.

| Agent | What you need | How you sign in |
|---|---|---|
| **OpenCode Go** (the quickest to answer) | Nothing, to start: without a key it offers a few free models. For more, a key from [opencode.ai/auth](https://opencode.ai/auth); making an account there is free | Tap **Get a key**, copy the key on the page that opens, come back and paste it |
| **OpenRouter** (any model on openrouter.ai, run by the OpenCode engine) | An API key from [openrouter.ai/keys](https://openrouter.ai/keys) | Tap **Get a key**, paste it. Not yet tried with a real key on a phone |
| **Claude Code** | A Claude account | The browser opens Anthropic's sign-in and returns. If it can't, the card asks you to paste the code the page shows |
| **Gemini (Antigravity)** | A Google account | The browser opens Google's sign-in and returns |
| **Codex** | A ChatGPT account | A device code: tap **Open sign-in**, enter the code. **Use another device** shows a QR code to do it on another phone or computer |

**The cheapest way to try agents is OpenCode Go.** Skip the key at first: the Agents app opens on OpenCode Go with
its free models (marked **Free**). The free models change over time; the phone lists only the ones it checked. When a
free model hits its usage limit, the chat says so and offers to switch model or to sign in.

Typing a long key on a phone is slow. The source tree (not the 8.2 image) has a pairing sheet that takes a key from a
computer on the same Wi-Fi or USB link ([CHANGELOG.md](../CHANGELOG.md)).

You can sign in to several agents and switch between them per chat. Settings > Agents shows which are signed in.

## 3. Ask for something

- **The Agents app**: type in "Ask anything", pick the **Provider**, **Model** and **Effort** under the box, and send.
  The chat shows each step as it happens. Past chats are under the history button.
- **Search on the home screen** (swipe up on Home, "Ask"): a question gets an answer; a task (do this, change that)
  goes to the agent.
- **Voice**: say "Hey &lt;name&gt;" (the name you gave the agent in setup; "Agent" if you didn't), or long-press the
  power key, or swipe up from a bottom corner. Timers, alarms, opening apps and settings are understood on the phone,
  offline. Anything else goes to your signed-in agent.

Good first requests: "Make the status bar clock orange", "Build me a tip calculator app", "Turn on battery saver at
30 percent", "Add a live wallpaper with falling snow", "Open Wikipedia and find the 10T's release date".

Changes to the look of the phone become **mods**: personal changes kept apart from the stock shell, so updates still
apply. The Mods app lists them and switches each one off ([phone-seed/docs/MODS.md](../phone-seed/docs/MODS.md)).

## 4. While an agent works: the trust setting

Some steps an agent takes on your behalf (a tap in an app, a text it sends) can ask you to "Confirm it's you" with
your fingerprint or passcode. On the 8.2 image they always ask. In the source tree you choose, in
Settings > Privacy > "While an agent works" (also on Settings > Agents and in the Agents app):

| Setting | What happens |
|---|---|
| **Don't ask while an agent is working** (the default) | Covered steps go ahead while the phone is unlocked, a passcode is set, and a task you started is running. The step list says "Allowed without asking" |
| **Ask once every 15 minutes** | One fingerprint or passcode opens a 15 minute window. Any lock ends it |
| **Always ask** | Every covered step asks, as on 8.2 |

Each kind of step has its own switch: taps and keys in apps (on), texts the agent sends (on), and the voice
assistant's steps after it read a web page or the screen (off, because that is where injected instructions come
from).

Some things **always ask**, whatever the setting: payments (any button that says pay, buy, subscribe, transfer and the
like), showing or filling saved passwords, passkeys, app lock, security settings, a mod's OK and automations. Making
the setting less strict needs your fingerprint or passcode; making it stricter needs nothing. Nothing is trusted while
the phone is locked or when no passcode is set.

## 5. What agents can do

- **Change the phone**: themes, wallpapers, icon styles, the home screen, the lock screen, quick settings tiles,
  status bar items, gestures, compositor rules. Look changes are mods you can switch off.
- **Build apps and widgets**: web apps that appear on the home screen, checked with the phone's own app checker
  before the agent says it is done; home screen widgets that follow the phone's widget standard
  ([phone-seed/docs/APPS.md](../phone-seed/docs/APPS.md), [phone-seed/docs/WIDGETS.md](../phone-seed/docs/WIDGETS.md)).
- **Run the system**: install packages (pacman, Flatpak), add services, change settings in `/etc`, through
  `phone-sudo`.
- **Use the phone like a person**: read the screen, tap, type, scroll and go back in any app, the browser and Android
  apps. You see a pointer where it acts, and a **Stop** button ends the run
  ([phone-seed/docs/AGENT-USE.md](../phone-seed/docs/AGENT-USE.md)).
- **Use the phone's own tools**: device status, Wi-Fi and Bluetooth, brightness, timers and alarms, the weather,
  notes, files, photos and notifications, through a typed tool server
  ([phone-seed/docs/TOOLS.md](../phone-seed/docs/TOOLS.md)).
- **Follow the phone's rules**: each agent reads `~/phone/AGENTS.md` (the same file as
  [phone-seed/AGENTS.md](../phone-seed/AGENTS.md)) and the guides in `~/phone/docs/`. One change per turn, a commit
  for each working change, a screenshot check before saying a UI change is done.

## 6. What agents can't do

- **Start work on a locked phone.** No new turn starts while the phone is locked. A turn already running goes on,
  but the screen tools wait until you unlock.
- **Get past the guard.** `phone-sudo` refuses disk and partition tools, the bootloader and modem storage, the guard
  and snapshot tools, accounts and passwords, reboot and power-off. A refusal is final; the agent tells you rather
  than looking for a way around it.
- **Reboot or power off the phone.** They ask you.
- **Read your saved passwords.** No route hands a password, passkey or one-time code to an agent.
- **Pay without asking you**, whatever the trust setting.
- **Run without the cloud.** There are no local language models yet: every agent turn, and every voice question the
  phone can't answer itself, is a call to your provider.
- **Make phone calls you can rely on.** Calls have never been made with a SIM on Weirdfish
  ([KNOWN-ISSUES.md](../KNOWN-ISSUES.md)).

## 7. Undo

- **A turn**: Undo on the chat's Done row, "Undo last change" in the Agents app's menu, or Settings > History. It
  reverts the turn's file changes on `/` and `/home`, the settings it changed through the phone's API, and apps it
  made or changed.
- **Not covered**: agent sign-ins, Wi-Fi and Bluetooth pairings, caches and logs, things that live only in memory
  (running programs, brightness, volume), and a hand edit of `settings.json`.
- **A mod**: switch it off in the Mods app.
- **A broken phone**: three failed boots roll the system back by itself; hold Volume Up while powering on to roll
  back at once ([docs/INSTALL.md](INSTALL.md), section 12).

Snapshots are a safety net, not a security boundary.

## 8. What leaves the phone

When you use a signed-in agent, what you say or type to it goes to that agent's provider, together with whatever the
agent reads on the phone to answer: files, notifications, notes, the screen. Voice questions the phone can't answer
itself go to the same provider with the time, your town (no coordinates) and a short phone status, unless you turn
that context off. The phone's own software sends no usage data, analytics or crash reports, and the agents run with
their vendors' telemetry turned off where the program allows it. The agent programs themselves are third-party
tools whose network behaviour has not been reviewed.

Settings > About > Privacy and AI has a switch for each kind of use and a list, kept on the phone only, of each piece
of data handed to a provider.

Don't sign agents in to accounts you can't afford to have misused, and don't keep secrets on the phone that an agent
could read.

## 9. Turning it off again

- **Sign out** of one agent: Settings > Agents, its card.
- **Turn agents off**: Settings > Agents > **Turn off agents**. The root rule is removed at once; agents stop working
  until you turn them back on. What stays is a short fixed list of root actions for the phone's own features, such as
  installing updates ([SECURITY.md](../SECURITY.md)).
