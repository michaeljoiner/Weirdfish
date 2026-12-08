#!/bin/sh
# Marks the current boot as healthy. Runs after graphical.target.
#
# Files in /var/lib/phone-boot (plain text, read by the initramfs):
#   attempts  one integer. The initramfs adds 1 before switch_root; this
#             script writes 0 once the boot is healthy.
#   good      one integer: the snapper root snapshot number taken at the last
#             healthy boot. The initramfs restores / from it after 3 failures.
#   ok        the boot id of the last healthy boot (informational).
#
# Optional health checks: executable files in /etc/phone/boot-checks.d. If any
# exits non-zero the boot is not marked healthy.
set -u
PATH=/usr/local/sbin:/usr/local/bin:/usr/bin
export PATH

D=/var/lib/phone-boot
mkdir -p "$D"

if [ -d /etc/phone/boot-checks.d ]; then
    for check in /etc/phone/boot-checks.d/*; do
        [ -x "$check" ] || continue
        if ! "$check"; then
            echo "phone-boot-ok: check $check failed, boot not marked healthy" >&2
            exit 1
        fi
    done
fi

write_atomic() {  # write_atomic <file> <content>
    # no mv after a failed write (disk full): a short "good" breaks the initramfs's rollback
    if ! printf '%s\n' "$2" > "$1.tmp"; then rm -f "$1.tmp"; return 1; fi
    sync "$1.tmp" 2>/dev/null
    mv -f "$1.tmp" "$1"
}

write_atomic "$D/ok" "$(cat /proc/sys/kernel/random/boot_id)"

num=$(snapper --no-dbus -c root create --description "boot ok" \
        --cleanup-algorithm number --userdata "boot=ok,important=yes" --print-number 2>/dev/null) || num=""
case "$num" in
    ''|*[!0-9]*) echo "phone-boot-ok: could not create snapshot, keeping previous good" >&2 ;;
    *) write_atomic "$D/good" "$num" ;;
esac

# Release images: after a healthy boot, drop old broken roots left by a rollback (@broken-YYYYmmdd-HHMMSS at the
# top level). The newest stays for 7 days so the owner can still look at it. Only exact names are touched.
if [ -e /etc/phone/release ] && [ -n "$num" ]; then
    top=/run/phone-boot-top
    mkdir -p "$top"
    if mount -o subvolid=5 LABEL=ovaltine-root "$top" 2>/dev/null; then
        newest=$(ls -d "$top"/@broken-* 2>/dev/null | grep -E '/@broken-[0-9]{8}-[0-9]{6}$' | sort | tail -1)
        cutoff=$(date -d '7 days ago' +%Y%m%d%H%M%S)
        for b in $(ls -d "$top"/@broken-* 2>/dev/null | grep -E '/@broken-[0-9]{8}-[0-9]{6}$'); do
            stamp=$(basename "$b" | sed 's/^@broken-//; s/-//')
            if [ "$b" = "$newest" ] && [ "$stamp" -gt "$cutoff" ]; then continue; fi
            btrfs subvolume delete "$b" >/dev/null 2>&1 && echo "phone-boot-ok: removed old broken root $(basename "$b")"
        done
        umount "$top"
    fi
fi

# A kernel update (phone-kernel-update) is proven once a boot gets this far: keep the saved kernel for --rollback,
# but the initramfs no longer reverts it on failed boots.
if [ -f /var/lib/phone-kernel/pending ]; then
    echo "phone-boot-ok: kernel update $(cut -d' ' -f1 /var/lib/phone-kernel/pending) confirmed"
    rm -f /var/lib/phone-kernel/pending
fi

# Reset last: attempts == 0 means this boot finished everything above.
write_atomic "$D/attempts" 0
