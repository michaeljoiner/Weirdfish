# System access, undo and boot safety

Verified against `rootfs/overlay/usr/local/bin/phone-sudo`, `phone-snap`,
`usr/local/lib/phone-agent/*`, `etc/phone/guard.conf`, `etc/sudoers.d/*`,
`etc/snapper/*`, `initramfs/init`, `rootfs-plan/GUARDRAILS.md`. The phone's copies of these
files are root-owned and not writable by you.

## Root access: phone-sudo

You run as the phone user. In your PATH, `sudo` is a shim (`/usr/local/lib/phone-agent/bin/sudo`)
that forwards to `/usr/bin/sudo -n /usr/local/bin/phone-sudo <cmd>`. Sudoers lets the phone user run
only `phone-sudo` and `phone-snap` without a password; any other use of
real sudo asks for the owner's password and fails for you. `phone-sudo` parses the command,
logs the verdict to `/var/log/phone-sudo.log`, then runs it as root with a clean environment
(`PATH=/usr/local/sbin:/usr/local/bin:/usr/bin`, `HOME=/root`).

```sh
sudo pacman -S --needed htop            # allowed
sudo systemctl restart bluetooth        # allowed
sudo install -m 644 ~/90-x.rules /etc/udev/rules.d/90-x.rules   # allowed (/etc, not a protected file)
phone-sudo --check systemctl stop sshd  # prints the verdict, runs nothing
# phone-sudo: refused: systemctl stop sshd is not allowed (sshd keeps the phone reachable). Ask the owner if this is really needed.
```

`phone-sudo --check <cmd>` prints `phone-sudo: allowed` (exit 0) or the refusal (exit 77).
Refusal text is a decision. Report it to the owner and stop; do not rewrite the command to
sneak the same effect through an interpreter.

### Refused (defaults)

| Area | Refused |
|---|---|
| Disks | `dd` to or from `/dev`, `/sys`, `/proc`; `mkfs*`, `fdisk`, `sfdisk`, `sgdisk`, `gdisk`, `parted`, `wipefs`, `blkdiscard`, `hdparm`, `flashrom`, `fastboot`, `edl`, `nvme format`; any path resolving to `/dev/sd*`, `/dev/disk/*`, `/dev/mmcblk*`, `/dev/ufs*`, `/dev/mtd*`, `/dev/nvme*`, `/dev/mem`, `/sys/firmware`, `/proc/sysrq-trigger`, `/proc/kcore` |
| btrfs | `device`, `check`, `rescue`, `replace`, most `filesystem` verbs (show, df, usage, du, sync are fine), deleting `/` or snapshot subvolumes, `set-default`, making snapshots writable |
| snapper | `delete`, `rollback`, `undochange`, `set-config`, `create-config`, `cleanup`, `modify` (only `phone-snap` does these; `list`, `status`, `create` read or add only) |
| The guard itself | Writing, deleting or moving `phone-sudo`, `phone-snap`, `/usr/local/lib/phone-agent`, `/etc/sudoers*`, `/etc/snapper`, `/etc/phone/guard.conf`, `/etc/fstab`, `/etc/systemd/system/phone-*`, `/var/log/phone-sudo.log`, `/.snapshots`, `/home/.snapshots`, `/var/lib/phone-snap`, `/var/lib/phone-boot`, `/etc/passwd`, `shadow`, `group`, `gshadow`. Reading is fine |
| Power | `reboot`, `poweroff`, `halt`, `shutdown`, `kexec`, `systemctl reboot|poweroff|halt|isolate|rescue|emergency|default|hibernate`, starting reboot or rescue targets, writing `/sys/power/state` (`systemctl suspend` is allowed) |
| Units | `stop`, `disable`, `mask`, `kill`, `edit`, `revert`, `link` on sshd, NetworkManager, systemd-networkd, systemd-logind, greetd, dbus, snapperd, polkit, `phone-*`, `getty@ttyGS0`, `serial-getty@ttyGS0`, and the core targets. `restart` is allowed |
| Accounts | `passwd`, `chage`, `usermod`, `userdel` for root or the phone user, wheel group changes, `chpasswd`, `visudo`, `vipw`, `su`, `runuser`, `pkexec`, `nsenter`, `chroot`, `unshare`, `setpriv` |
| Modules | `rmmod`, `modprobe -r`, `insmod` of `ufs*`, `qcom_q6v5_pas`, `msm`, `btrfs`, `dwc3*`, `phy*`, `qcom_battmgr`, `pmic_glink*`; `rmmod -f` always |
| pacman | Removing linux-firmware, systemd, glibc, pacman, sudo, btrfs-progs, snapper, openssh, networkmanager, greetd, bash, coreutils, util-linux, filesystem, base, nodejs, python; `-Rc`; `--overwrite '*'` style globs; `-U` from outside `/var/cache/pacman/pkg`, `/home/<user>`, `/tmp`, or URLs outside archive.archlinux.org and archlinuxarm.org |
| Parsing | Backticks, `$(...)`, any `$` expansion, `eval`, `source`, here-docs, subshells, brace expansion, redirects to anything under `/dev` except `/dev/null`, interactive or stdin shells, `sudo -i`, `sudo -s`, `sudo -u <other>`, `env -S` |

Everything else is allowed: `pacman -S/-Syu`, writing `/etc` and `/usr/local` (except the above),
enabling and restarting other services, udev rules, loading modules, `sysctl -w`, `nft`,
`ip`, `iw`, `nmcli`, `bluetoothctl`.

Practical tips: write plain commands, one per call. For files use `sudo install -m 644 ~/file /path`
or `sudo tee /path < ~/file` (the redirect is read by your own shell), not `sudo sh -c "echo ... > file"`. Inline interpreter
code and scripts you wrote are scanned for the worst literals (raw disk paths, the guard's
files). This is a seatbelt against mistakes and prompt injection, not a sandbox: do not test it.

### guard.conf

`/etc/phone/guard.conf` (root-owned, read on every call, owner edits it) can add rules:

```ini
[paths]
denied = /home/<user>/secrets      # no access at all
protected = /etc/hosts /boot        # read-only for agents
[packages]
protected = mkinitcpio linux-aarch64*
[units]
protected = tailscaled
```

The shipped file has these lines commented out. You cannot change it through `phone-sudo`.

## Snapshots and undo

Settings an agent turn changes through the phone API live in `~/.local/share/phone/settings.json`, which the
snapshots leave out. Since #61 (2026-12-04) `shell/settingsjournal.mjs` records them per turn, and "Undo this turn"
puts them back alongside the file undo (docs/ASSISTANT.md).

Layout: snapper configs `root` (`/`) and `home` (`/home`) on btrfs, snapshots in `@snapshots`.
The `phone` template keeps up to 60 numbered snapshots (10 important), no timeline snapshots,
and cleans on space pressure. `snap-pac` is installed, so pacman transactions also leave snapper
snapshots on `root` (default snap-pac behavior, config UNVERIFIED).

Per turn (`shell/snap.mjs`, run by the server, not you):
1. Before the agent starts: `phone-snap pre <turn-id> <prompt>` makes a `pre` snapshot in both configs.
2. After it ends: `phone-snap post <turn-id>` makes the `post` snapshots and records the changed paths.
3. State is in `/var/lib/phone-snap/turns.json`.

The owner's Undo calls `phone-snap undo <turn-id>`: it first takes a `single` backup snapshot of
the current state (so the undo can itself be undone), then runs `snapper undochange pre..post`
for each config. If a later turn or a manual edit touched the same files, undo is refused
(exit 3, lists the conflicts) unless forced from the UI. `phone-snap restore-before <turn-id> --force`
rewinds that turn and everything after it. Snapshots are of whole subvolumes, so anything the
turn changed on `/` or `/home` is included, whoever changed it. `~/phone/.git` is left out of the
snapshots: git's index, refs and logs change with every commit, so before 2026-10-22 any later commit
made every undo a conflict, and reverting them would rewind the branch. The undo restores
the turn's files and phone-server records it as a new commit, "Undo agent turn <id>" (`shell/snap.mjs`
`commitUndo`), so history only moves forward.

Settings an agent changed through the API are undone too (`shell/settingsjournal.mjs`). settings.json is in
`~/.local/share/phone`, which the snapshots leave out, so the server journals them instead: while a turn runs, every
write to an `/api/*` module route that is not from the owner's own pages (the shell's, the overlay's or the lock screen's
WebKit, or an app page) records each setting it changed (a top-level key, or one field such as `appearance.accent`)
with its value before the turn and the value the agent left, in `~/.local/share/phone/turn-settings/<turn>.json`
(kept across a server restart; the newest 200). `POST /api/undo`, after phone-snap's undo succeeds, puts each one back
that still holds the agent's value, through the module's own code where the change needs it (appearance: theme.css and
the home page; night light, colour filter, dark mode schedule). One changed again since (by the owner) stays as it is
and is reported. Server-owned keys (chat threads, the chosen agent, layout undo, migration marks) are never journaled.
Not covered: a hand edit of settings.json, settings in other files (camera, translate), hardware state (brightness,
volume, Wi-Fi), and a turn whose snapshot failed.

Apps a turn made or changed are undone too (`shell/appsjournal.mjs`). The owner's own and agent-made apps live
in `~/.local/share/phone/apps` (`USER_APPS_DIR`), which the snapshots leave out so the apps survive OS updates and adopt,
so an undo used to leave an agent's new app on the home screen. Now `snap.pre` hashes every user app (a folder with a
`manifest.json`; `node_modules` and `.git` skipped) and copies it aside before the agent starts, in
`~/.local/share/phone/turn-apps/<turn>/` (`pre.json` and `before/<id>/`; kept across a server restart, the newest 200
turns, at most 64 MB of copies per turn). `snap.post` keeps only the apps the turn created, edited or deleted.
`POST /api/undo`, after phone-snap's undo succeeds, removes an app the turn created the way Remove does
(`webapps.removeApp`: the folder, a web app's `.desktop`, the launcher index) and puts an edited or deleted one back byte for
byte (files the turn added go). An app changed again since the turn, or one too big to have been copied, stays as it is
and is reported (`apps.kept`). Not covered: per-app data an app wrote inside its own folder during the turn is rolled back
with it; data elsewhere (localStorage, a JSON file at the top of `apps/`) is not touched; an app window that is open
keeps showing until it is closed.

What undo does NOT touch (`/etc/snapper/filters/phone.txt`):
- `~/phone/.git` (git keeps the history; an undo is a new commit)
- `~/.local/share/phone` (server settings and chat history; settings an agent changed through the API and apps in
  `apps/` are journaled and undone, see above), `~/.claude`, `~/.codex`,
  `~/.local/share/opencode`, `~/.gemini`, `~/.claude.json`, keyrings, `~/.local/state`,
  `~/.npm`, `~/.cache`, `~/.mozilla`, `~/.bash_history`
- `/var/log`, `/var/cache`, `/var/lib/NetworkManager`, `/var/lib/bluetooth`, `/var/lib/phone-snap`,
  `/var/lib/phone-boot`, `/var/lib/systemd/timesync`, `/tmp`, `/var/tmp`
- Nested subvolumes, which no snapshot holds and the Volume Up rollback (it swaps `@` only) leaves alone when they sit
  under `/home`: `/home/.phone-lock` (passcode state), `~//.local/share/flatpak`. `/var/lib/fp-jv` is one too,
  but on `@`, so a rollback drops its contents (wanted for prints)

So Wi-Fi passwords, Bluetooth pairings, agent logins and your app data in
`~/.local/share/phone/` survive an undo. It also cannot undo running processes, kernel or
hardware state, or anything sent over the network. A package install is undone as files; the
pacman database lives in `/var/lib/pacman` which IS snapshotted, so it stays consistent.
A restarted service keeps running old code until it is restarted again, so tell the owner when an undo needs a restart.

Your side: commit in `~/phone` so `git revert` can undo part of a turn. Do not call `phone-snap`
yourself, and do not try to delete snapshots.

If the server is restarted mid-turn (including by you), the turn keeps running in its own
systemd scope (`phone-turn-<id>.scope`, output in `~/.local/share/phone/turns/<id>.out`);
the new server resumes following it and still takes the `post` snapshot when it ends.

## Off-phone backup

Snapshots live on the same flash as the data, so a lost, dead or wiped phone takes them with it. The off-phone backup
(first cut 2026-11-06) copies the owner's home to the owner's Mac, encrypted on the phone.

- **Who runs it:** the Mac (`port/tools/phone-backup/backup` in the development tree), as root over SSH, when the phone
  is reachable. The phone has no timer of its own. Do not start it yourself, and do not touch `/var/lib/phone-backup`.
- **How:** `/usr/local/sbin/phone-backup run` takes a read-only btrfs snapshot of `/home`, bind-mounts it over
  `/home/<user>` in a private mount namespace, and runs restic on it. The Mac's rest-server is reachable only as
  `127.0.0.1:18765` on the phone, through the Mac's `ssh -R` tunnel. Nothing listens on the network.
- **Encryption:** restic (AES-256 and Poly1305). The key is in `/var/lib/phone-backup/key` (root only, outside
  `/home`), and the owner's copy is in the Mac's login Keychain (item "10T phone backup"). Without the key the backup
  cannot be read. The Mac keeps only ciphertext in `~/PhoneBackups/10t`.
- **Append-only:** code on the phone, root agents included, can add snapshots but cannot delete or rewrite old ones.
  Thinning runs on the Mac (`tools/phone-backup/prune`: 7 daily, 5 weekly, 12 monthly).
- **What goes:** `/home/<user>` minus caches and things that download again (`/etc/phone/backup-excludes`; tune it with
  `phone-backup sizes`), plus Wi-Fi connections and Bluetooth pairings. A second small snapshot (tag `meta`) holds the
  package and unit lists, the `~/phone` HEAD and a sha256 sample for the drill.
- **What doesn't go:** the passcode state (`/home/.phone-lock`, outside the home folder that is backed up) and the Passwords pepper with it, `/etc/shadow`, fingerprints (they stay in the sensor's
  TrustZone store) and the root filesystem (flashing rebuilds it).
- **What it contains:** browser cookies, agent logins and Wi-Fi passwords. Treat the key like the passcode.
- **Drill:** `tools/phone-backup/drill` on the Mac checks the repository, restores the latest snapshot to a scratch
  folder and compares it with the phone's sample. It also runs `git fsck` on `~/phone` and checks that every JSON file
  parses and every SQLite database passes `integrity_check`. It writes an HTML report to the maintainer's unpublished notes.

Restoring onto a phone (after a wipe, or onto a new one): set the phone up and install restic, then on the Mac run
`backup --init` (keeps the existing key and repository, sends the key to the phone) and `backup --restore [SNAPSHOT]`
(default the latest). The phone writes the restore only to `/home/.phone-restore`, never over the live home. To swap it in, stop the session (`systemctl stop greetd` from SSH as
root), move `/home/<user>` aside, move `/home/.phone-restore/home/<user>` into its place, and reboot. Wi-Fi and
Bluetooth files are under `/home/.phone-restore/etc` and `/home/.phone-restore/var`; copy them back by hand.

## Boot safety

State files in `/var/lib/phone-boot/` (plain text, protected from you, not snapshotted):

| File | Meaning |
|---|---|
| `attempts` | The initramfs adds 1 before switching root; `phone-boot-ok.service` writes 0 once the boot is healthy (20 s after graphical.target, plus any executable check in `/etc/phone/boot-checks.d/`) |
| `good` | Snapper `root` snapshot number taken at the last healthy boot ("boot ok") |
| `ok` | Boot id of the last healthy boot |
| `rolled-back` | Written after a rollback: timestamp, snapshot, reason |

Rollback: if `attempts` is 3 or more at boot, the initramfs renames `@` to `@broken-<timestamp>`
and makes a writable snapshot of the `good` snapshot as the new `@`. The broken root stays on
disk as `@broken-<timestamp>` for the owner to inspect. `/home` is not rolled back.

Owner key chords at power-on (read by the initramfs):
- Hold Volume Down: do not boot Arch; stay in the initramfs with a USB serial shell and telnet
  on `172.16.42.1:23` (USB link only) for repairs.
- Hold Volume Up: roll back to the last healthy snapshot now, even before three failures.

The phone also powers itself off at 3300 mV per cell (`phone-lowbatt.service`, started by a udev rule while discharging under 3.4 V per cell; UPower's critical action is off so the gauge percent never does it). That is not a boot failure; the next boot starts normally.

Things that make a boot count as failed: anything that keeps `graphical.target` from being reached
within the check window or a failing boot check. So: never edit `/etc/fstab`, never disable
`greetd` or `NetworkManager` (the guard blocks these), and be careful with kernel module options and udev
rules for display, storage, USB and power. Those are the changes most likely to cost the owner a boot loop.

## Never

| Do not | Why |
|---|---|
| Write partitions, bootloader, modem or sensor calibration storage | Can brick the phone; calibration and IMEI data cannot be regenerated |
| Reboot or power off | A bad moment loses the turn and its undo; the audio teardown makes reboots slow (up to a minute). Ask the owner |
| Get around the guard (interpreters, `systemd-run`, writing units that run commands as root) | It is there to keep the phone recoverable. It will say no, and the log records the attempt |
| Touch `/var/lib/phone-boot`, `/var/lib/phone-snap`, `/.snapshots` | Breaks undo and boot rollback |
| Stop or mask sshd, NetworkManager, systemd-networkd, greetd, `phone-*` | They are how the owner uses and repairs the phone |
| Play loud or full-scale audio | Speaker protection does not run yet; the -6 dB DSP gain cap (4106, both MultiMedia1 and 2) is the only safeguard (docs/HARDWARE.md) |
| Leave heavy jobs running (builds, encoders, loops) | 8 GB shared with the compositor, WebKit and an agent; check `free -h` first |
| Print or commit agent tokens | `~/.claude`, `~/.codex` hold logins |
