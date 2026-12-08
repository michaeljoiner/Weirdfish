#!/bin/sh
# First boot setup: grow the btrfs filesystem, create the snapper configs,
# take the "factory" snapshots. Run once by phone-firstboot.service.
#
# Layout: flat btrfs. @ is mounted at /, @home at /home and @snapshots at
# /.snapshots (already in /etc/fstab). /home/.snapshots is a nested subvolume
# that snapper creates inside @home.
set -eu
PATH=/usr/local/sbin:/usr/local/bin:/usr/bin
export PATH

STATE=/var/lib/phone-snap
DONE=$STATE/.setup-done

log() { echo "phone-firstboot: $*"; }

mkdir -p "$STATE" /var/lib/phone-boot
chmod 700 "$STATE"

btrfs filesystem resize max / || log "resize failed, continuing"

# Root config. /.snapshots is an existing mount of @snapshots, and
# create-config wants to make its own subvolume there, so do the Arch wiki
# dance: unmount, remove the directory, let snapper create its subvolume,
# delete that, and put the @snapshots mount back.
if ! snapper --no-dbus -c root get-config >/dev/null 2>&1; then
    if mountpoint -q /.snapshots; then
        umount /.snapshots
    fi
    rmdir /.snapshots 2>/dev/null || true
    snapper --no-dbus -c root create-config -t phone /
    btrfs subvolume delete /.snapshots
    mkdir -p /.snapshots
    mount /.snapshots
    chmod 750 /.snapshots
fi

# Home config. snapper makes /home/.snapshots as a nested subvolume of @home.
if ! snapper --no-dbus -c home get-config >/dev/null 2>&1; then
    snapper --no-dbus -c home create-config -t phone /home
fi

# App store (docs/APP-STORE.md): Bazaar lists Flatpak apps from a user-level Flathub remote (no polkit agent runs, so
# system-wide installs from the GUI would wait for a password prompt that never shows). The user's Flatpak storage is
# its own subvolume inside @home, so home snapshots skip it (an undo never deletes apps). The remote comes from the
# repo file the image ships, so this works offline; the catalog downloads on the store's first refresh.
if command -v flatpak >/dev/null 2>&1 && id phoneuser >/dev/null 2>&1; then
    fp=/home/phoneuser/.local/share/flatpak
    if [ ! -e "$fp" ]; then
        install -d -o phoneuser -g phoneuser /home/phoneuser/.local /home/phoneuser/.local/share
        btrfs subvolume create "$fp" >/dev/null 2>&1 || mkdir -p "$fp"
        chown phoneuser:phoneuser "$fp"
    fi
    runuser -u phoneuser -- env HOME=/home/phoneuser flatpak remote-add --user --if-not-exists flathub \
        /usr/share/phone/flathub.flatpakrepo || log "could not add the Flathub remote"
fi

systemctl enable snapper-cleanup.timer || log "could not enable snapper-cleanup.timer"
systemctl start --no-block snapper-cleanup.timer || true

for cfg in root home; do
    if ! snapper --no-dbus -c "$cfg" list --columns description 2>/dev/null | grep -qw factory; then
        snapper --no-dbus -c "$cfg" create --type single --description factory \
            --cleanup-algorithm number --userdata important=yes
    fi
done

# Release images: a hostname per phone (ovaltine-xxxx from the device serial, else the machine id), so two phones
# on one network do not both answer as ovaltine.local. The development phone keeps "ovaltine".
if [ -e /etc/phone/release ] && [ "$(cat /etc/hostname 2>/dev/null)" = ovaltine ]; then
    sn=$(tr ' ' '\n' < /proc/cmdline | sed -n 's/^androidboot.serialno=//p' | head -1)
    [ -n "$sn" ] || sn=$(sed -n 's/^androidboot.serialno = "\(.*\)"$/\1/p' /proc/bootconfig 2>/dev/null | head -1)
    [ -n "$sn" ] || sn=$(cat /etc/machine-id 2>/dev/null)
    suffix=$(printf '%s' "$sn" | tr -cd 'a-zA-Z0-9' | tr 'A-Z' 'a-z' | tail -c 4)
    if [ -n "$suffix" ]; then
        hostnamectl set-hostname "ovaltine-$suffix" 2>/dev/null || echo "ovaltine-$suffix" > /etc/hostname
        log "hostname ovaltine-$suffix"
    fi
fi

touch "$DONE"
log "done"
