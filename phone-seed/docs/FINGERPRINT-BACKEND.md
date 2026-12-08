# Fingerprint backend contract

How the phone's fingerprint daemon talks to the sensor. Two parts, written by two people:

- `fpjv-backend` (private, not in this repo): a root C program that owns the trusted apps (`uff_jv`) through
  `/dev/tee0`, the QTEE file listener, the read-only persist mount, sensor power and reset. It knows nothing about
  D-Bus, users or policy.
- `fpjvd` (this repo): a root daemon that owns the system bus name `net.reactivated.Fprint` and implements the
  fprintd API (`Manager`, `Device`) that `shell/fprint-helper.py` and `pam_fprintd` already speak. It starts the
  backend on demand, maps fprintd finger names to backend template ids, and checks callers.

They talk over the backend's stdin and stdout: one command per line in, one JSON object per line out. stderr is a
free-form log (no template or calibration data in it, ever).

## Files on the phone

| Path | Owner, mode | What |
| --- | --- | --- |
| `/usr/local/libexec/fpjv-backend` | root, 0700 | the backend |
| `/usr/local/lib/fpjv/ta/` | root, 0700 dir, 0600 files | TA images (moved from `/var/tmp/fpbuild/ta`, which tmpfiles may clean) |
| `/var/lib/fp-jv/` | root, 0700, its own btrfs subvolume | everything the TA saves: through the REE file listener 0xa (`data/...`: the template list and state) and the GP file listener 0x7000 (the templates at `data/vendor_de/0/fpdata/<id>` plus `.bak` and `.bak.bak`, 1,040,384 bytes each, which QSEE's "fts" storage encrypts and integrity-protects before they leave TrustZone; `gp/...` for GP objects without a full path), plus `fpjvd`'s `fingers.json` |
| `/run/persist-ro` | root, 0700 | persist, mounted `ro,noload` by the backend after `blockdev --setro`, unmounted on `close` |

## Commands (stdin)

| Line | Meaning |
| --- | --- |
| `open GROUP` | power the sensor, load `uff_jv`, register the file listener, config + INIT, set the active group (`GROUP` is a small integer, the Linux uid) with its template directory under `/var/lib/fp-jv/` |
| `list` | enumerate templates for the active group |
| `enroll` | start an enroll; the backend picks the new template id |
| `verify` | start one verify attempt against all templates of the group |
| `finger [X Y]` | the spot is lit and HBM is on: capture now. Sent once per touch while an enroll or verify waits for a finger. `X Y`: the touch point in panel pixels (0 < X < 1080, 0 < Y < 2412), passed to the TA in ENROLL_DOWN and AUTH_DOWN (+0x32, +0x34, u16; the TA logs it as `tp_info`); without them 0,0 |
| `cancel` | stop the running enroll or verify |
| `remove ID` | delete one template (`ID` from `list` or `enroll`) |
| `close` | release the TA, unmount persist, sensor power off and reset low, then exit 0 |

EOF on stdin acts like `cancel` then `close`.

## Events (stdout)

Every line has `ev`. Results use fprintd's own strings so `fpjvd` can pass them straight through.

| Event | Fields |
| --- | --- |
| `ready` | after `open`: `ok`, `error?`, `stages` (enroll touches needed), `max` (templates allowed) |
| `list` | `ids` (array of integers) |
| `need-finger` | an enroll or verify waits for the next `finger` |
| `captured` | `ms` (since `finger`): CAPTURE_IMG returned; the frame is taken and HBM may go off (feature extraction and the match need no light) |
| `enroll` | `result`: `enroll-stage-passed`, `enroll-retry-scan`, `enroll-remove-and-retry`, `enroll-completed`, `enroll-failed`, `enroll-data-full`, `enroll-unknown-error`; `stage`, `of`; `id` on `enroll-completed` |
| `verify` | `result`: `verify-match`, `verify-no-match`, `verify-retry-scan`, `verify-remove-and-retry`, `verify-unknown-error`; `id` on a match |
| `removed` | `id`, `ok` |
| `cancelled` | the running operation stopped |
| `error` | `error` (short text), `fatal` (bool; after a fatal error the backend closes and exits) |

A `retry` or `remove-and-retry` result is followed by another `need-finger`; `enroll-completed`,
`enroll-failed`, `verify-match`, `verify-no-match` end the operation.

## How fpjvd uses it (behaviour the backend can rely on)

- fpjvd starts the backend on the first claim that needs the sensor (enroll, verify, delete) and sends `open GROUP`
  (the phone user's uid), then `list` as soon as `ready` says `ok`, to drop names whose template is gone.
- `close` may arrive at any time, also before `open` finished or after a failed `open`; the backend must exit 0 (fpjvd
  waits 8 s, then kills it). fpjvd closes the backend 15 s after the last operation, and on `ready` with `ok:false`.
- One operation at a time. `cancel` is answered with `cancelled` whether or not anything runs. fpjvd cancels an
  operation that has had no event for 120 s, and when its client leaves the bus.
- `remove ID` is only sent while nothing runs. Enrolling a finger that already has a print is `enroll` then, after
  `enroll-completed`, `remove OLD` (before the `enroll` when the store is full, so `enroll-data-full` is not hit).
- A `verify-match` whose `id` is not in fingers.json (or is not the finger a client named) is reported as no match.
- `max` and `stages` from `ready` are cached in fingers.json so properties answer before the sensor is opened.
- The test stand-in is `usr/local/libexec/fpjv-backend-fake` in `port/rootfs/overlay` (canned results, no sensor).

## The touch sequence

1. The page shows the ring. A touch inside it fills the spot white and calls `/api/fingerprints/spot {on:true}`,
   which writes backlight 4095 (HBM).
2. After the spot frame is on glass (the page waits two animation frames) and the backlight write is done, the server
   tells `fpjvd`: `org.phone.Fpjvd.FingerAt(q x, q y) -> b` (or `Finger() -> b` without a point) at `/org/phone/Fpjvd` on
   the system bus (the phone user and root only; `net.reactivated.Fprint.Device` stays the standard API). `fpjvd` writes
   `finger X Y` to the backend when it is waiting for one, or holds the finger until the next `need-finger`. The call
   answers true once the backend says `captured` (or the operation ends; 3 s at most), false at once when no operation
   runs.
3. The server turns HBM off as soon as the call answers (about 200 ms after the touch: ENROLL_DOWN 30 ms, CAPTURE_IMG
   130 to 140 ms). The backend goes on with the features and answers with an `enroll` or `verify` event.

Measured 2026-11-04 (no finger): at normal brightness CAPTURE_IMG reports kind 5101 (`JV0301CheckImageMaxPixel` 114, too
dark); with HBM the frame passes even with no wait after the brightness write, and an empty frame is then rejected by
GET_FEATURE or ENROLL_IMAGE with 5304. ENROLL_IMAGE reports `remain=20` (20 touches).

## The GP file listener (0x7000)

The trusted app saves a template with SAVE_TEMPLATE (2009): QSEE writes three copies (`<id>`, `<id>.bak`,
`<id>.bak.bak`) through listener 0x7000 with the "absolute path" commands (0 read, 1 write, 2 remove, 3 rename; 4 to 7
are the GP data directory, 8 to 11 persist, 12 the version), the same commands and request layout as the stock
`libdrmfs.so`. The shared buffer is 504 KiB, so QSEE asks for up to 515,824 bytes per write. Like stock, the listener
does at most 512,000 bytes per request and answers the short count; QSEE sends the rest at the next offset (512,000 +
512,000 + 16,384 for one copy). Reads are clamped the same way. Persist commands can read; every write, remove and
rename to persist is refused.

The backend's log says how a save went (no data, only sizes; the numbers are what a full save should show):

    save: SAVED: SAVE_TEMPLATE rc 0 in N ms; listener 9 writes, 3121152 bytes, 0 failed
    save: template 379871856 stored and listed: enrol complete

or `save: NOT SAVED (TA refused or storage failed): SAVE_TEMPLATE rc 238 ...` with the failed write count, and every
listener request has its own `gpfs:` line (command family, path, offset, count, result). Owner session 3
(2026-11-04 20:12) failed because the listener refused 515,824-byte writes with EINVAL; fixed in backend 1104e.

## If the backend dies

The backend's own crash handler turns the supply off on SIGSEGV, SIGBUS, SIGABRT and SIGILL. For a death it cannot
catch (SIGKILL, the OOM killer) fpjvd does it: any exit that was not a clean `close` makes fpjvd write `disabled` to the
supply state file and unmount `/run/persist-ro`.

## Policy that is not the backend's job

PIN rules (after boot, 72 h, 4 h, 5 misses), who may enroll, and unlocking all stay in `phone-pin`, the server and
`docs/SECURITY.md`. The backend never decides to unlock anything.
