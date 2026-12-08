# Modem (cellular)

Snapdragon X65 modem (MPSS remoteproc), no SIM fitted in the owner's phone. Since 2026-11-18 (modem2 lane) cellular is
automatic: the modem boots parked at every boot and ModemManager runs, so a SIM that goes in is picked up with no command.
With no SIM this costs nothing measurable (numbers below). The capability table and the SIM test plan are at the end.

## Stack

- `phone-cellular.service` (system, enabled, `/etc/systemd/system`, source `port/rootfs/overlay`): runs
  `phone-cellular daemon`, which does `phone-modem boot` (boot the modem, leave it in low-power), starts ModemManager,
  makes the NetworkManager connection "mobile" if it is missing, and watches the SIM tray (below).
- Firmware sits in `/usr/lib/firmware-modem`, bound into `/run/modemfw` by `phone-modem boot|start`.
- `tqftpserv` (QRTR TFTP, service 4096) and `rmtfs -r -P` (read-only EFS, unit `rmtfs-ro`) sleep in poll() (0 wakeups).
- pd-mapper and the QRTR name server are in the kernel.
- `ModemManager` 1.24.2: the unit stays disabled; phone-cellular.service starts it after the modem is up. It runs with
  `--test-no-suspend-resume` (drop-in `/etc/systemd/system/ModemManager.service.d/10-resume.conf`, see "Suspend and resume").
- NetworkManager connection "mobile" (gsm, `ifname *`): APN chosen by the phone from the SIM (`shell/apndb.mjs`, "Automatic
  APN" below; NetworkManager's own `gsm.auto-config` lookup until a SIM has answered), autoconnect with endless retries,
  metered, no data roaming (`gsm.home-only yes`), IPv4 and IPv6.
  NetworkManager enables the modem (online) and connects it by itself when a usable SIM is there and `nmcli radio wwan` is on.
- `ipa` (modem data path) loads at boot. Never unload it.
- The shell: `shell/cellular.mjs` (`/api/cellular`, the `cellular` event; docs/API.md), Settings > Mobile network
  (`shell/ui/settings-mobile.js`), the Cellular tile and airplane mode (`nmcli radio wwan`, shell/controls.mjs), the status
  bar bars (only with a SIM in; on the home page and, from `$XDG_RUNTIME_DIR/phone-cellular`, in phone-shell's native bar
  over apps), the cellular call provider (shell/calls.mjs), call sound (`shell/callaudio.mjs`, "Call audio" below),
  Messages (shell/messages.mjs), the fake modem for UI tests (`shell/fakemodem.mjs`, `bin/phone-fake-modem`).

## Commands (root)

    phone-modem boot       boot the modem and leave it parked (phone-cellular.service at boot)
    phone-modem start      boot the modem, set it online (phone-locd for GPS)
    phone-modem stop       park it (low-power mode, still booted; this is the idle state). Leaves it online when
                           cellular uses it (ModemManager's modem enabled or registered), so a GPS session ending
                           never cuts calls, texts or data
    phone-modem status     remoteproc state, our state file, QMI operating mode
    qmicli -d qrtr://0 --dms-get-operating-mode
    qrtr-lookup            QMI services the modem offers (DMS, NAS, WDS, UIM, Voice, Phonebook are there)
    phone-cellular report  state, carrier profile, IMS and this boot's journal, IDs removed (tester issues)
    port/tools/power/deepsleep-check.sh   (from the Mac) deep sleep check, run with the modem parked

Never shut it down (`phone-modem off` is for debugging): the SoC then gets no deep sleep until a reboot.
Never write modem NV/EFS or the modemst1, modemst2, fsg, persist partitions (backup and restore: "Carrier profiles" below). Do not log IMEI, IMSI, ICCID.

## Idle cost (2026-10-18, kernel #114/#115)

Parked: `tqftpserv` and `rmtfs` have 0 wakeups, no timers, no ModemManager. `smp2p-modem` counted 0
interrupts and the `ipa` IRQ 0 in a 20 s window. No modem-attributed work item or hrtimer shows up in
`tools/power/hwp-wakeups.py` (the top entries are dwc3/USB, ncm, ath11k, the ADSP's glink). Earlier
measurement with the modem parked: 85 to 89 s of deep sleep in 90 s (docs/POWER.md). I could not repeat
`deepsleep-check.sh` with the modem parked on #115: the phone dropped off the network during the run.

## The first-boot crash, cause found

Symptom: 40 s after the modem comes up, "DOG detects stalled initialization", then remoteproc recovery.
Cause: a race in the kernel QRTR name server. The router core sends its own HELLO to the modem from a work
item; if the modem's HELLO arrives first, `qrtr_node_enqueue()` returns -EAGAIN for every non-HELLO packet
(`hello_sent` not set yet), `announce_servers()` gives up on the first server, and the modem never learns
about tqftpserv, rmtfs or pd-mapper. Evidence: in all 8 boots with a modem start on 2026-10-17, every crashed
start (boots -13, -11, -8, -3, twice in -3) logged `failed to announce new service` 4 ms before "modem is now
up" and no tqftpserv request followed; every clean start had neither. About half of all starts lose the
announcement. It is not IPA: IPA finished setup 2 s (or, on #114, 60 s) before the modem in every case, and
the loss still happens on #114.

Fixes:
- Userspace, in place now: `phone-modem start` counts `failed to announce new service` in dmesg 1 s after
  the start and, if it grew, stops and starts the remoteproc again (up to 4 times). Tested on #113 and #114:
  8 restarts caught in 14 starts, 0 DOG crashes.
- Kernel, for main: `kernel/drafts/modem/0001-net-qrtr-ns-wait-for-our-hello-before-announcing-servers.patch`
  retries the announcement while it returns -EAGAIN. `git apply --check` passes on the build tree. It also
  covers the same message the Wi-Fi node (7) logs on every resume. After flashing it, the user-space retry
  never fires; `journalctl -t phone-modem` shows if it still does.

## Call audio on this SoC (first research, 2026-10)

- Mainline has no voice-call path for SM8450 that I could find. Voice runs on the modem's DSP; the codec
  needs a route from the modem to the speaker or earpiece, and something has to open the voice stream.
- postmarketOS msm8916 uses `q6voiced`, a daemon that opens the PCM device when ModemManager or oFono reports
  a call, and says it is a stopgap until a kernel codec-to-codec link exists
  (https://gitlab.postmarketos.org/a-wai/q6voiced, https://ayakael.net/forge/pmaports/commit/7d278ccca77936b3bf65e8c72cac4941589d232b).
  That relies on kernel support for the QDSP6 voice path on msm8916, not on SM8450.
- UNVERIFIED for SM8450: whether `q6voice` DAIs exist in our kernel (`aplay -l`, `grep -i voice /proc/asound/*`),
  how postmarketOS handles calls on sm8250/sm8350/sm8550 (callaudiod switches UCM verbs `VoiceCall`; the verb
  needs a modem to codec route), and the ovaltine UCM files.
- Plan for the day a SIM goes in: (1) check call state and data first, they need no audio; (2) look for a voice
  DAI in `aplay -l` and the DT (`git grep -i q6voice` in the kernel tree); (3) if there is none, calls are
  possible only with a headset or speaker through a Bluetooth HFP link, or with the modem's own audio path
  patched in as a kernel project (draft to main); (4) callaudiod plus a `VoiceCall` UCM verb once a path exists.

## ModemManager with no SIM (checked 2026-10-30, kernel #155)

ModemManager 1.24.2 takes the modem on its own: udev tags `qrtr0` and `rmnet_ipa0` as one `qcom-soc` device, the
qcom-soc plugin makes modem 0 (primary port qrtr0 over QMI, net port rmnet_ipa0, drivers qrtr and ipa, firmware
Q_V1_P14, 2G/3G/4G/5G supported). With no SIM it goes unknown, locked, then `failed` with reason `sim-missing` about
35 s after it starts ("Couldn't check unlock status: GW primary session index unknown" is how a missing card looks to
it). That is the clean no-SIM answer; the harmless warnings are no IMEI (the modem reports one only with a SIM), and
the SUPL server and assistance data indications timing out after 10 s each. "SIM hot swap setup succeeded" is logged,
so a SIM inserted later is picked up without restarting ModemManager. APN autodetect: `mobile-broadband-provider-info`
(20251101) is installed and NetworkManager already lists `qrtr0` as a gsm device; `phone-cellular up` makes the
connection with `gsm.auto-config yes`.

`phone-cellular` (`/usr/local/sbin`, root) is the one command for the owner:

    sudo phone-cellular up [APN]   modem + ModemManager, waits for SIM and network, makes the "mobile" connection, connects
    sudo phone-cellular status | down
    sudo phone-cellular sms list | send NUMBER TEXT | read N | delete N

With no SIM, `up` prints "No SIM card" and exits 2 (also says there is no emergency calling), `down` puts everything
back (ModemManager stopped, modem parked). SMS goes through ModemManager's messaging interface (`mmcli --messaging-*`).
Since 2026-11-18 phone-cellular.service runs it at boot (below). ModemManager and `phone-locd` both talk QMI LOC to the
modem; that is fine: on 2026-11-18 a GPS fix with ModemManager running (no SIM) came in 25 s (29 satellites in view,
9.7 m), and after phone-locd quit the modem went back to low-power with ModemManager still in failed/sim-missing. With a
SIM, `phone-modem stop` at the end of a GPS session leaves the modem online when ModemManager has it enabled.

Emergency calling: not available, with or without a SIM. Since 2026-11-26 `POST /api/calls/dial` refuses an emergency number
through every provider (`isEmergency` in shell/cellular.mjs: 112, 911, 000, 08, 110, 118, 119, 999, common national numbers
and the SIM's own EF_ECC list) with code `emergency` and a reason that is true for the state: no SIM, or call sound that has
never been tried on a real call. The Phone app, the Emergency screen (`/api/emergency` `why`) and Settings say the same.
Refusing is deliberate: a call that seems to connect with no voice wastes the time of someone who needs help. Revisit
only after a SIM test has two-way sound on a normal call (an owner decision, not a code default).

VoLTE and IMS feasibility (research, nothing tested; UNVERIFIED for this carrier and modem build): MM's QMI voice
service places circuit-switched calls. US carriers have shut down 2G and 3G, so a call there needs VoLTE: the modem's IMS
stack needs the application processor side that stock runs as vendor daemons (imsdaemon, imscmservice, IMS data
over a second rmnet bearer) which have no mainline equivalent. Without IMS, data and SMS over IMS may fail too (SMS
can fall back to SMS-over-NAS only if the carrier allows it). So after the SIM goes in, expect: registration and data (works
if the carrier gives LTE data without IMS), SMS maybe, voice calls probably not. Test in this order and write what
`mmcli -m 0` shows: registration-state, access-technologies, `qmicli -d qrtr://0 --nas-get-system-info` (look for the LTE voice support / IMS fields). Also check
`aplay -l` for a voice DAI before expecting call audio (section above).

## Automatic cellular (2026-11-18, modem2 lane)

What happens with no command typed:

1. Boot: `phone-cellular.service` boots the modem (#258 retry included), parks it, starts ModemManager. With no SIM,
   ModemManager ends in failed / sim-missing about 35 s later and the modem stays in low-power (checked: operating mode
   `low-power` before, during and 80 s after ModemManager's start).
2. SIM in at boot: ModemManager finds it, NetworkManager sees a usable gsm device, enables it (online), registers and
   connects "mobile" with the APN from the provider database. The status bar shows bars and the network type (type only
   off Wi-Fi), the Settings row shows the operator.
3. SIM put in later: the modem watches the tray itself (no AP GPIO: stock DT `oplus_sim_detect`, `Hw,sim_det = "modem_det"`)
   and sends UIM slot status indications. ModemManager's hot swap handles that; `phone-cellular` also runs
   `qmicli --uim-monitor-slot-status` and restarts ModemManager if a card shows up and ModemManager still says
   sim-missing 20 s later (logged as `phone-cellular: SIM tray: card present`). UIM reads the tray in low-power mode:
   card status answers `error: no-atr-received` there with the tray empty, so the card is powered and probed while parked.
4. Locked SIM: Settings > Mobile network asks for the PIN (PUK when blocked). The PIN goes to ModemManager over D-Bus
   from stdin (never in argv or a log); the page will not spend the last try.
5. Off switches: the Mobile network switch, the Cellular tile and airplane mode all set `nmcli radio wwan`: off disables
   the modem through NetworkManager (low-power), on brings it back. The old tile ran `sudo -n phone-modem` and always
   failed (the phone user has no password-less sudo for it).

Idle cost with no SIM (2026-11-18, kernel 7.3.0-rc7 #187): ModemManager 0 CPU ticks and 0 wakeups in 60 s, 17.6 MB RSS;
`qmicli` monitor 0 wakeups in 60 s; `smp2p-modem` and `ipa` interrupts unchanged over 60 s; the phone-cellular shell 0.
ModemManager does wake for system bus broadcasts (logind session changes, polkit `Changed`): every ssh login from
the Mac makes a few; nothing on a timer. A registered modem costs power (radio paging, signal polls every 30 s by
ModemManager): not measured, needs a SIM.

## APN coverage, manual APN, roaming, metered, IP type (2026-11-18)

Automatic APN: `mobile-broadband-provider-info` 20261111-1 is installed (677 providers, `serviceproviders.xml`, dated 2026-11-12;
`apns-conf.xml` sits next to it). NetworkManager 1.58.1's wwan plugin (`libnm-wwan.so`) reads that file when the "mobile"
connection has `gsm.auto-config yes`: it matches the SIM's operator id (MCC+MNC) and fills in APN, user and password at
connect time. ModemManager 1.24.2 does not read the database; it only gives NetworkManager the operator id. Not yet seen with
a SIM: whether NetworkManager logs `Auto-config` / the APN it picked (`journalctl -u NetworkManager | grep -i apn`). The
database lacks many MVNOs and small carriers, hence the manual editor.

Settings > Cellular > Mobile data (shown with no SIM too: these are settings of the NetworkManager connection "mobile", they
apply when a card goes in; only the network type needs the modem):

| Row | What it sets | nmcli |
|---|---|---|
| Mobile data | autoconnect, up/down | `connection.autoconnect`, `con up/down mobile` |
| Data roaming | off by default | `gsm.home-only yes` (roaming off) / `no` |
| Metered connection | on by default | `connection.metered yes` / `no` |
| IP type | IPv4 and IPv6 (default), IPv4 only, IPv6 only | `ipv4.method` / `ipv6.method` `auto` or `disabled`; NetworkManager hands ModemManager the bearer type |
| Access point (APN) > Edit | APN, user name, password, authentication, MMS | `gsm.auto-config no`, `gsm.apn`, `gsm.username`, `gsm.password`, `ppp.refuse-pap/chap/mschap/mschapv2/eap` |
| Preferred network type | 5G, 4G, 3G, 2G | `mmcli --set-allowed-modes` and `--set-preferred-mode` |

- Authentication: Automatic (nothing refused), PAP (refuses CHAP, MS-CHAP, EAP) or CHAP (refuses PAP, MS-CHAP, EAP).
  NetworkManager derives the bearer's allowed auth from those flags. "Automatic" in the editor goes back to the database
  and clears user, password and auth. A password left empty on Save keeps the saved one (the page never receives it; the state
  only says `hasPassword`). The APN is checked (letters, digits, dot, dash, underscore), nothing goes through a shell.
- NetworkManager quirk (found on the phone): `nmcli con modify mobile gsm.password ""` reports success and keeps the saved
  password, and `gsm.auto-config yes` is then silently dropped. Clearing it takes `gsm.password-flags 4 gsm.password ""` in one
  call, then `gsm.password-flags 0` (`clearPassword()` in shell/cellular.mjs; the test fake behaves the same way).
- MMS address, proxy and port are stored in `~/.local/share/phone/mms.json`, not in NetworkManager. Left empty, mmsd-tng
  looks the carrier's MMS address up in the provider database by itself; filled in, the Messages server hands them to
  mmsd-tng (`CarrierMMSC`, `CarrierMMSProxy`) within a minute ("Picture and group messages" below).
- Checked 2026-11-18 with no SIM: shell tests (`shell/test/cellular-apn.test.mjs`, a fake nmcli that keeps `con modify`
  values) and the harness state `settings-mobile` (rows present, editor opens). On the phone: the connection is gsm,
  `auto-config yes`, metered, home-only, IPv4 and IPv6 `auto`. From ssh `mmcli --set-allowed-modes` is refused by polkit
  (`Device.Control`, no session); the shell server runs in the owner's session and is allowed (docs above), so the mode
  change is tested through `POST /api/cellular/mode`. With no SIM ModemManager's modem is `failed`; a refusal there reaches the
  page as "The modem takes a network type once a SIM is in".
- Still needs a SIM: a real connect through the database APN, roaming on a roaming network, IPv6-only behaviour on the
  carrier, and the mode change taking effect on air.

## Suspend and resume (2026-11-18)

Before this, ModemManager lost the modem at every suspend: after the resume `mmcli -L` said "No modems were found" and
the journal had `couldn't check support for device 'qcom-soc': not supported by any plugin`. A SIM put in after the
phone had slept would never have been picked up.

Cause (ModemManager 1.24.2 source): by default it removes every modem when the system suspends (src/main.c
`sleeping_cb`) and on resume re-scans udev (`mm_base_manager_start`, `process_scan` in src/mm-base-manager.c). Our modem
is a QRTR node, and ModemManager adds QRTR modems only from its QRTR bus watcher's "node added" signal, set up once at
daemon start. The node never leaves in s2idle (no qrtr, remoteproc or ipa kernel lines at either resume), so nothing
re-adds `qrtr0`; the re-scan finds only `rmnet_ipa0` (`Missing port probe for port (net/rmnet_ipa0)`) and no plugin
takes that alone. Not timing: `mmcli --scan-modems` runs the same udev-only scan and cannot help.

Fix:
- `ModemManager --test-no-suspend-resume` (the drop-in above): ModemManager does nothing at suspend or resume. The modem
  stays powered while the SoC sleeps and its QRTR socket keeps queued messages, so nothing is missed. Tested with no SIM:
  the modem keeps its object path (`Modem/0`), no ModemManager log line, about 0 CPU per resume, deep sleep passes.
- `--test-quick-suspend-resume` was tried first and dropped: with no SIM its resume sync treats the failed modem as a
  new SIM and re-probes it (33 s with no modem on the bus, a new `Modem/N` each time), and a suspend that lands inside
  that re-probe waits out logind's 5 s inhibitor delay. With a SIM, quick mode's "terse" state (fewer indications while
  asleep) might save power; check that during the SIM test.
- Guard: the sleep hook `/usr/lib/systemd/system-sleep/phone-cellular` starts `phone-cellular resume-check` (transient
  unit `phone-cellular-resume-check`) after each resume. It waits 45 s, then if ModemManager runs, the modem remoteproc is
  up and `mmcli -L` lists no modem for another 60 s, it restarts ModemManager and logs it (`journalctl -t phone-cellular`).
  When all is well it does one `mmcli -L` per resume and logs nothing.

Check after a resume: `mmcli -L` lists the modem, `journalctl -u ModemManager -t phone-cellular --since -5min` has no
"not supported by any plugin" and no restart line.

## Carrier profiles, SIM slots and bands (2026-11-18)

- `qmicli -d qrtr://0 --pdc-list-configs=software`: 25 carrier profiles are in the modem's own storage, all inactive
  with no SIM (the list shows 25 at most, see the correction below): Telekom-RO, WOM, Movistar, Entel, LTC, NCell, Vivo, TIM Brazil, Claro Brazil, Volte_PTCRB, Rogers, C Spire,
  Vianova, WE, Mobifone, Postemobile, Plintron, Lycamobile, Commercial-Met (Metro), GCI, Telus, Bell, Sunrise,
  Oversea-Commercial_DS, CUHK. No T-Mobile, AT&T or Verizon profile is loaded. The firmware folder has 330
  (`modem_pr/mcfg`). `--pdc-list-configs=platform` lists 0.
- Correction (2026-11-18 21:20): the 25 is a limit of the list command, not of the modem. The modem holds
  every profile of the stock list `modem_pr/mcfg/configs/mcfg_sw/oem_sw.txt` (261 of the 330 firmware files). Asked by
  ID (the SHA1 of the `mcfg_sw.mbn`), it has T-Mobile, AT&T, Verizon, Vodafone Germany, Jio and the rest. Deleting a
  listed one only moves the next into view, and no tqftpserv request follows. The "QMI error 41" on a load means the
  ID is already there: loading a profile the modem lacks works (EI_VoLTE after a delete, Non_VoLTE-ATT which is not in
  the stock list), and loading it a second time gives 41 again.
- Stock never loaded MBNs from Android either (`persist.vendor.radio.sw_mbn_update=false`), so the modem most likely
  picks a profile itself when a SIM goes in. UNVERIFIED until a SIM test. `phone-carrier-profile` is the safety net.
- `phone-carrier-profile` (root, `/usr/local/sbin`, on the phone since 2026-11-18): builds a table from the trailer of
  every `mcfg_sw.mbn` in the phone's own firmware (carrier name, MCC/MNC list, ICCID prefix list; 330 profiles, 536
  MCC/MNC pairs, 94 countries) into `/var/lib/phone/carrier-profiles.tsv`, rebuilt when the firmware changes. Commands:
  `table`, `pick MCC MNC`, `status`, `list`, `info`, `select`, `deactivate`, `delete`, `load`, `apply`. It replaces
  `pdc-load.py` and the qmicli workaround (qmicli 1.38 still segfaults on `--pdc-load-config`).
- Choice when several profiles name the same network: no lab or test files, then an ICCID prefix match, then profiles
  in the stock list, then the host network before an MVNO, then the later stock line. The files carry no GID1 or SPN,
  so an MVNO SIM (Cricket, Visible, Metro) gets the host's profile unless its ICCID prefix is in no host list.
  310-260 gives Commercial-TMO, 310-410 VoLTE-ATT, 311-480 CDMAless-Verizon, 262-02 Germany-VoLTE-Vodafone, 405-857
  Commercial-Reliance (Jio). A network in no file (for example most prepaid-only MVNOs) is left to the modem.
- `phone-cellular` runs `phone-carrier-profile apply` at boot and when a card turns up: it reads the SIM's MCC/MNC from
  ModemManager, and if the active profile is not the table's, loads it if missing, selects and activates it. It logs
  the profile name and MCC/MNC only (`journalctl -t phone-cellular`). `touch /etc/phone/carrier-profile.off` turns it
  off. UNTESTED with a card; the phone-cellular side is staged on the Mac, not yet on the phone.
- No-SIM test by hand (2026-11-18 21:16 to 21:20, modem stayed up, ModemManager stayed at sim-missing, no restart):
  select and activate worked for Commercial-TMO, VoLTE-ATT, CDMAless-Verizon, Germany-VoLTE-Vodafone and
  Commercial-Reliance, each active within 1 s and confirmed with `status` and `--pdc-list-configs` (the active one
  joins the 25 listed). Load worked for two missing profiles, delete for an inactive one. Deleting the active profile
  reports success but the modem keeps it. `deactivate` went back to no active profile, which is how it was left.
  modemst1, modemst2 and fsg hash the same as the backup afterwards. Not checked: that a change is gone after a
  reboot. The test left the modem as it found it, so a reboot now shows nothing. Checked 2026-11-19 at the #188 flash: Commercial-TMO was selected and active
  before the reboot, `status` after it said "active: none". A profile change does not survive a reboot.
- With a SIM, check one thing: `sudo phone-carrier-profile status` names your carrier's profile about 2 minutes after
  boot, and `journalctl -t phone-cellular -b | grep -i profile` says whether the modem chose it or we did.
- Modem storage is never written to flash: rmtfs runs with `-r`, which keeps the modem's EFS writes in a RAM shadow
  buffer (upstream rmtfs storage.c). PDC loads and deletes last until the next reboot (or rmtfs restart), then the
  modem sees the flash copy again. Checked: all five partitions hash the same as the backup after the tests.
- Backup (2026-11-18, before any PDC write): `port/private/modem-backup-2026-11-18/` on the Mac (mode 600, not in git):
  modemst1, modemst2, fsg, fsc, persist images, `SHA256SUMS`, `pdc-before.txt` (the 25 profiles). Restore is main's
  call and only matters if rmtfs ever runs read-write: with the modem parked or off, `dd if=X.img
  of=/dev/disk/by-partlabel/X bs=1M conv=fsync` per partition, check sha256 against SHA256SUMS, reboot.
- One SIM slot on this phone: `--uim-get-slot-status` reports 1 physical slot, ModemManager `sim-slots` length 1. The
  stock bootloader runs this CPH2417 single-SIM (`androidboot.radio.multisim.config = "ssss"` in /proc/bootconfig).
  Spec sites list two nano-SIM slots for every 10T; other models run dual SIM ("Other 10T models" below). No eSIM.
- Capabilities: gsm-umts, lte, 5gnr; modes 2G to 5G (preferred 5g); 53 bands enabled (`mmcli -m any` current-bands).
- IMS QMI services exist on the modem (IMS application 33, IMS settings 18, IMS private 77); the AP-side IMS data
  service (what 81voltd provides on other phones) does not.

## Other 10T models (2026-11-18)

Audited on the Mac from OnePlus's own Android 12 rollback packages on `oxygenos.oneplus.net` (reached as INSTALL.md
section 3 says). Only the needed partitions were read, with HTTP range requests into payload.bin, and nothing was kept
in git. NA is the development phone's package. Tool: `port/tools/firmware/rpayload.py URL --list | --part NAME`.

| Model | Region | Build | Package | Project | SAR mark |
|---|---|---|---|---|---|
| CPH2417 | North America | A.09 | `4188_sign_CPH2417_11_A_OTA_0090_all_5f7153_10100001.zip` | 21842 | FCC |
| CPH2415 | EU and rest of world | A.08 | `4248_sign_CPH2415_11_A_OTA_0080_all_44864f_10100111.zip` (4.54 GB) | 21842 | EUEX |
| CPH2413 | India | A.08 | `4190_sign_CPH2413_11_A_OTA_0080_all_e63867_00011011.zip` (4.72 GB) | 21842 | IN |
| PGP110 | China (OnePlus Ace Pro, ColorOS) | not audited | no official package found, only third-party mirrors | 21841 | |

An earlier brief had CPH2413 and CPH2415 swapped. The model, region and SAR props in each package's my_manifest and
my_region settle it: CPH2415 is EU/ROW, CPH2413 is India.

Modem firmware (the modem partition, 910 files):
- India's modem.img is byte-identical to North America's.
- EU's is the same Qualcomm release (`MPSS.DE.1.0.c11-00029-WAIPIO_GEN_PACK-1.9095.62`, meta build
  `Palima.LA.1.0.r1-00220`), built a day earlier: 475 files differ. Of the 416 MBNs among them, 337 differ only in
  their hash/signature segments. Real content changes are the modem, ADSP, CDSP and SLPI segments, the `so/` modules,
  and two carrier profiles (NA/TMO/Commercial, OPLUS_EXP/NA/Metro/Commercial).
- Carrier lists are the same in all three: `oem_sw.txt`, `mbn_sw.txt`, `oem_hw.txt`, `mbn_hw.txt` and the file list of
  the 330 software profiles match, so the #222 table (built on the phone from its own files) fits every model.
- Hardware profiles: all three ship the same six (`mcfg_hw/generic/common/Waipio/STANDALONE/`: LA/SS, LA/SS_CDMALess,
  LA/DSDS, LA/DSDS_CDMALess, WD/SS, WD/DSSA).

Firmware extraction (`tools/firmware/manifest.tsv`, 776 oem files, scored against each package):

| Model | Match | Differ | Missing | What differs |
|---|---|---|---|---|
| CPH2417 | 776 | 0 | 0 | (check of the method) |
| CPH2413 | 773 | 3 | 0 | `vendor:firmware/a730_zap.mdt`, `a730_zap.b02` (GPU zap shader), `vpu20_4v.mbn` (video); same size, about 1,590 bytes each: re-signed copies |
| CPH2415 | 318 | 458 | 0 | the same 3 vendor files plus 455 modem files (above) |

So both need `--accept-other-build`, and nothing is missing. `extract-firmware.sh` now prints the model and project,
says so for CPH2413 and CPH2415, and refuses PGP110 or an unknown project unless `--accept-other-build`.

Dual SIM:
- Stock Android does not choose. All three packages set `persist.radio.multisim.config=dsds` and copy the stock
  bootloader's `ro.boot.radio.multisim.config` over it (odm `subsys_daemon.rc`). The bootloader picks per unit: this
  CPH2417 gets `ssss` (`hw_region_id 3`, `ro.vendor.oplus.radio.na.multisim.config=ssss`). Android never loads a hardware
  or software MBN in any of the three (`persist.vendor.radio.hw_mbn_update` and `sw_mbn_update` are false); the modem
  picks its own profile.
- The port boots with the stock bootloader, so the same bootconfig reaches Linux: `/proc/bootconfig` has
  `androidboot.prjname`, `androidboot.hw_region_id` and `androidboot.radio.multisim.config`. `phone-cellular daemon`
  logs them at boot (`journalctl -t phone-cellular | grep bootloader`), without IDs.
- Decision: no DSDS. ModemManager 1.24 runs one SIM at a time per modem, so dual standby would need a second stack.
  Loading the DSDS hardware MBN by hand would gain nothing and is risky. A two-slot phone is handled as "use whichever
  slot has a card": `phone-cellular`'s tray watch now reads every slot, and when the only card is in an inactive slot it
  runs `mmcli --set-primary-sim-slot=N` (logged as `SIM tray: card only in slot N`). Tested on the Mac with recorded
  qmicli output; UNTESTED on a two-slot phone.

Bands: the modem firmware is the same, so the bands come from each phone's RF hardware and its own modem storage, not
from our image. This CPH2417 enables LTE 1, 2, 3, 4, 5, 7, 8, 12, 13, 17, 18, 19, 20, 25, 26, 28, 30, 32, 38, 39, 40, 41,
46, 48, 66, 71 and NR n1, 2, 3, 5, 7, 8, 20, 25, 28, 30, 38, 40, 41, 48, 66, 71, 77, 78 (`mmcli` current bands). OnePlus's
spec pages: UK (CPH2415) the same minus B46/B48/n48; India (CPH2413) LTE 1, 2, 3, 4, 5, 7, 8, 18, 19, 20, 26, 28, 34,
38, 39, 40, 41 and NR SA n1, 3, 5, 8, 20, 28, 38, 40, 41, 77, 78. The US spec page is gone.

India: the IN package sets `ro.oplus.radio.region_netlock_enable=true` (country IN), an Android-side OnePlus feature
that Weirdfish does not have. Whether the modem enforces anything is not known; a foreign SIM in a CPH2413 is a test case.

What to warn testers about: CPH2413 and CPH2415 should work like the CPH2417 (same kernel, device tree project, modem
release) but are untested and need `--accept-other-build`. PGP110 is refused: a different hardware project, ColorOS,
and no official package to check against. On a two-slot phone only one SIM works at a time.

## VoLTE / IMS groundwork (2026-11-18)

The modem runs the whole IMS stack (SIP, RTP, IPsec). The AP has one job: answer the IMS Data QMI service (770) and
bring up the "ims" data connection when the modem asks. 81voltd does that and creates the bearer through ModemManager
itself, so there is no "ims" connection in NetworkManager.

- Package: `port/packages/voltd/` (81voltd 1.2.0 plus two upstream logging fixes, commit a7794dd, GPL-2.0-or-later),
  built with `tools/pkgbuild/build-pkg voltd` into `rootfs/pkgs/81voltd/`, which image builds install. A drop-in
  orders the unit after ModemManager, ties it to ModemManager restarts and restarts it on failure. On the phone since
  2026-11-18 21:24. The unit is not enabled.
- Start: `phone-cellular` starts `81voltd.service` after the carrier profile is settled, and only when ModemManager
  reports a SIM (`ims_start`, at boot and when a card turns up). `touch /etc/phone/ims.off` keeps it off. The running
  phone-cellular.service has the old code until the next boot.
- No-SIM test (21:25): started by hand, `qrtr-lookup` shows "770 1 0 1 ... IMS data service" on the AP node, next to
  the modem's own IMS services (18 settings, 33 application, 77 private). Over 60 s: 0 CPU ticks, 0 context
  switches, 8.4 MB resident. The modem stayed up and in low power, no bearer was created. Stopped again afterwards;
  the service leaves the QRTR table when it stops.
- IMS settings from the modem (service 18, 33): not readable without a SIM. `qmicli --ims-get-ims-services-enabled-setting`,
  `--imsa-get-ims-registration-status` and `--imsa-get-ims-services-status` all answer InvalidOperation (70), with no
  profile and with the T-Mobile, AT&T, Verizon, Vodafone DE and Jio profiles active. They are in the SIM test below.
- What the profile files say (EFS items inside each `mcfg_sw.mbn`, read on the Mac with `port/research/mcfg-ims-scan.py`;
  per-profile output in the maintainer's unpublished notes): 278 of 330 set `IMS_enable` 1, `voice_domain_pref`
  3 (IMS preferred) and `sms_domain_pref` 1 (SMS over IMS preferred). That includes Commercial-TMO, VoLTE-ATT,
  CDMAless-Verizon, Germany-VoLTE-Vodafone, Commercial-Reliance and ROW_Commercial. 24 have IMS on but SMS not over
  IMS. About 20 turn IMS off (Non_VoLTE-ATT, Oversea-Commercial_DS, lab files). No profile is IMS-only for voice or
  SMS: "preferred" means the modem falls back to SMS over NAS or to CS where the network still offers it.
- Which carriers need IMS for SMS is a network matter and is not in the files. UNVERIFIED expectation: networks with
  no 2G or 3G left and no SMS over NAS (the three US carriers are the likely cases) send and receive texts only once
  IMS is registered; most others keep working without it. The SIM test settles it per carrier.
- Known 81voltd limits (its README): stopping it does not release the bearer (set the modem to low power and back),
  and ModemManager errors are not passed to the modem. No report of it on SM8350 or newer, so IMS registration here
  is UNVERIFIED. Calls would still have no sound (below).
- With a SIM, check: 2 minutes after boot, `systemctl is-active 81voltd` says active,
  `mmcli -m any | grep -A3 Bearer` lists a second bearer, `mmcli -b N` shows apn "ims" connected, and
  `sudo qmicli -d qrtr://0 --imsa-get-ims-registration-status` says registered. Then turn Wi-Fi off and send a text.

## Call audio on this SoC (updated 2026-11-26)

The 2026-11-18 note here ("no voice DAI, not possible yet") is out of date. Later work (2026-11-20, `port/kernel/drafts/calls/NOTES.md`,
`port/research/calls-acdb/`) built the ADSP voice path on AudioReach and proved it in loopback on the phone: kernel patch 0188
"q6apm voice call graphs from prebuilt images" (six `Voice ...` ALSA controls), the voice topology `8fb1c981` (an 8-input SAL on
TERTIARY_MI2S_RX, a splitter on TX_CODEC_DMA_TX_3), and a graph image made from the phone's own ACDB. Mic -> voice encoder ->
loopback -> decoder -> earpiece and bottom speaker, echo every 1.10 s, 0 DSP errors (`tools/hw/voice-loopback-selftest`). A
real call needs the modem's voice session id instead of the loopback one, and on US carriers VoLTE/IMS first
(`research/calls-acdb/phase2b-modem-call.md`).

Wired into the call framework 2026-11-26:
- `phone-voice-image` (root, `/usr/local/sbin`) makes `/usr/lib/firmware/qcom/sm8450/SM8475-ovaltine-voice4.bin` (0600) from
  `/usr/share/qcom/sm8475/OnePlus/ovaltine/acdb/acdb_cal.acdb` with the generator kept in `/usr/local/lib/phone-voice`
  (`kernel/drafts/calls/gen_stage2b_image.py` with `--acdb/--ids/--out`, plus `research/calls-acdb/{parse_acdb.py,
  gen_voice_image.py,ids.json}`). The image holds vendor calibration: made on each phone, never shipped. `phone-cellular
  daemon` runs `phone-voice-image --if-missing` at boot; build-rootfs.sh installs the generator (our own MIT code; the ID
  table comes from the public AudioReach headers), and the four generator files are on tools/release/public-allow.txt, so
  public images get call sound too: the vendor input is each phone's own ACDB, copied from its odm partition at first
  boot like the rest of the firmware. `--check` reports without changing anything.
- `shell/callaudio.mjs`: while a mobile call is active or held, it holds the speaker and mic back ends open with two silent
  `pw-cat` streams, sets Voice Graph 4, Voice VSID 0x11C05000 (VoiceMMode1, SIM 1), Voice Volume Step 7 (earpiece) or 3
  (speaker, `calls.mjs setRoute` changes it), then Voice Call Switch 1; off when no mobile call is left. A failed switch
  write (the driver's -110) is not retried during that call. A `cget` of the switch can read "off" while the path runs (seen
  2026-11-27), so only the write's result counts.
- `/api/cellular` `callAudio`: `none` (no controls or no image) or `ready`; `audio`: `off | on | failed` for the call in
  progress. Owner 2026-11-27: the UI does not call it untested; it says something only when the sound failed to start.
- Not done: Mute (no AudioReach control for it here; Mute is greyed out on mobile calls), echo cancellation on speaker (the
  proxy graphs have none; phase2b-modem-call.md section 3.5), Bluetooth headsets, ringback for outgoing calls (the path
  switches on at active, not at alerting).

Checked on the phone 2026-11-27 (8.1, kernel 7.3.0-rc7 with 0188, topology 8fb1c981): `phone-voice-image` made a 21704-byte
image from the phone's ACDB (sha256 of the ACDB 6813a4b2..., the manifest's); a fake call (`phone-fake-modem audio loopback`)
answered through `/api/calls/answer` switched the path on ("callaudio: on (loopback, earpiece)"), the mic capture shows the
loop at 4.9, 6.0, 7.1, 8.2, 9.3 s (1.10 s apart, the self-test's interval, growing: earpiece-to-mic feedback through the
loop), hang-up switched it off after 12 s, 0 DSP error lines, ADSP running, recovery restored. The self-test's own vowel
check did not pass (the test vowel played at 40% sink volume through the receiver was too quiet to correlate), so the
evidence is the 1.10 s echo train. Needs a SIM: whether the modem joins VSID 0x11C05000 on a live call (and VoLTE first).

## Capabilities (2026-11-18)

| Feature | State | Why |
|---|---|---|
| Modem boot, park | Works | measured; QRTR race fixed in kernel patch 0059, 5 of 5 recent boots clean |
| ModemManager sees modem, no SIM | Works | failed / sim-missing, qcom-soc plugin, qrtr0 + rmnet_ipa0 |
| Modem kept across suspend | Works | `--test-no-suspend-resume` plus a resume guard; tested with no SIM |
| SIM detect at boot | Ready, untested | standard ModemManager path |
| SIM hot insert | Ready, untested | ModemManager hot swap plus the tray watch fallback |
| SIM PIN / PUK | Ready, untested | Settings > Cellular, `phone-cellular pin`; a "SIM card locked" notification opens it (checked with the fake modem 2026-11-27) |
| Status bar signal | Ready, untested | bars and network type on the home page and over apps (native bar, `$XDG_RUNTIME_DIR/phone-cellular`); seen with the fake modem |
| Registration 2G/3G/4G | Ready, untested | 2G and 3G are shut down in the US |
| 5G NSA / SA | Ready, untested | modem reports 5gnr; ModemManager shows NSA as lte+5gnr; SA depends on the carrier profile |
| Mobile data, APN auto, IPv4/IPv6 | Ready, untested | NetworkManager autoconnect; APN chosen by the phone from the SIM (`shell/apndb.mjs`, tested against the real database); the IPA data path has never carried a packet |
| SMS send / receive, long, unicode | Ready, untested | ModemManager splits and joins parts; Messages app; needs SMS over NAS (carriers that only do SMS over IMS will fail) |
| MMS (pictures, group texts) | Ready, untested | mmsd-tng behind Messages; built and tested against a fake of its D-Bus API, never with a carrier ("Picture and group messages" below) |
| Voice calls (control) | Ready, untested | cellular provider in the call framework; the Phone app dials only over it (2026-11-27), whenever the phone has the voice path; ringing, answer, decline, keypad, end checked with the fake modem |
| Call audio (earpiece, speaker, mic) | Built, untested on a real call | ADSP voice path (patch 0188, topology, phone-made image) switched by `shell/callaudio.mjs`; proven in loopback through the call framework 2026-11-27; no Mute, no speaker echo cancelling, no Bluetooth |
| VoLTE / IMS | Ready, untested | 81voltd (IMS data service 770) is installed and starts when a SIM is ready; the carrier profile is set by phone-carrier-profile; registration needs a SIM test. No call audio either way |
| Emergency calls | Not available, refused | `/api/calls/dial` refuses emergency numbers with the reason; Phone app, Emergency screen and Settings say so |
| USSD | Not built | ModemManager supports it (`mmcli --3gpp-ussd-initiate`); no UI |
| Roaming, carrier switch | Ready, untested | data roaming off by default; a new SIM gets its APN from the database |
| Dual SIM, eSIM | Not possible | one SIM at a time at most (ModemManager has no dual standby); this phone is single-slot; no eSIM hardware. Two-slot phones: see "Other 10T models" |
| Wake on SMS or call with the screen off | Not working, fix drafted | measured 2026-11-18: a modem message does not wake the phone, it waits in the socket until the next wake. A kernel patch and a udev rule are drafted and not built yet; see "Wake on text or call" |

## Automatic APN (2026-11-26)

NetworkManager's own `gsm.auto-config` is wrong in ways that matter. Its lookup (nm-service-providers.c) takes the first
`<apn>` marked internet in the first provider that lists the network, and it asks with the registered network's MCC+MNC,
not the SIM's (nm-modem-broadband.c). Against the phone's database (20261111), checked 2026-11-26:

| SIM | NetworkManager would use | The phone uses |
|---|---|---|
| Verizon 311-480 | `vzwims` (the IMS APN, listed first) | `vzwinternet` |
| Vodafone UK 234-15 | `uk.lebara.mobi` (Lebara, an MVNO listed first) | Vodafone's `internet` (by the SIM's name or the network's) |
| AT&T 310-410 | `NXTGENPHONE` from AweSIM (AT&T's own entry marks no usage) | `NXTGENPHONE` from AT&T's entry |
| Mint 310-260 (SPN "Mint Mobile") | `fast.t-mobile.com` | `wholesale` (Mint's) |
| any SIM abroad | the visited network's APN | the SIM's home network's APN |
| a network not in the database | connection fails ("APN not found") | empty APN: the network's default for the subscription |

`shell/apndb.mjs` `auto()`: the SIM's home MCC+MNC (from the IMSI, `mmcli -i`, never kept), then the network's; among the
providers listing it, the one named like the SIM's SPN, then `primary="true"`, then the one named like the network, then one
not `primary="false"`, then the first; in it the first internet APN that is not an IMS APN, else the first unmarked one;
nothing: empty. `applyAuto()` in cellular.mjs writes that to the connection (`gsm.auto-config no`, `gsm.apn`, user, password,
auth) once per SIM and choice and logs `cellular: automatic APN: X from Provider (why, by sim|network); NetworkManager would
have used Y` (`journalctl --user -u phone-server`). State in `~/.local/share/phone/apn.json` (`mode` auto|manual); a saved
APN in Settings is manual and left alone; "Automatic" goes back. Settings shows "Automatic: APN (Provider)". `findGsmApn()`
keeps NetworkManager's exact behaviour for comparison (`data.autoPick.nm`). Tests: `shell/test/apndb.test.mjs` (fixture plus
the installed database for seven carriers; 12/12 on the phone).

## Fake modem (2026-11-26)

`bin/phone-fake-modem` (phone user, no sudo) puts `shell/fakemodem.mjs` in front of ModemManager for phone-server: cellular.mjs
and the Messages provider get their `mmcli`, `gdbus` and PIN answers from it and run their real code: Settings, both status
bars, the call framework (ringing, the lock screen's call screen, Recents), Messages, the SIM notice. NetworkManager is real
(the fake SIM's automatic APN is written to "mobile" and put back by `off`). Only while `$XDG_RUNTIME_DIR/phone-fake-modem`
exists (gone at reboot); every state says `fake: true` and Settings shows a test-mode banner. Scenarios: ready, searching,
roaming (Vodafone UK, home T-Mobile), weak, denied, pin, puk, missing, error. PIN 1234, PUK 12345678. `call`, `answer`,
`end`, `sms`, `signal`, and `audio loopback` (a fake call then switches the real ADSP voice path on in loopback: you hear
yourself in the earpiece 1.1 s later; root is not needed for it, the voice image is). Unit tests: `shell/test/cellular-sim.test.mjs`.
A fake call or text goes into the real Recents and Messages: delete them after a test.

## What the UI says (2026-11-27)

The owner's rule (2026-11-27): no "untested" or test wording on the screens. The status of each part is kept here and in
docs/SIM-TESTING.md, not in the UI. The one thing the UI always says is that emergency calls are not supported.

- Phone app (owner 2026-11-27: the Phone app is the SIM's dialer): under the keypad, "Connected to <carrier>.", "No SIM
  card.", "No mobile network right now." or "The SIM card is locked" with Unlock SIM, then "Calls over the mobile network
  aren't supported on this phone yet, and emergency calls (911) can't be made." (no other calling app is named). Message opens
  Messages on that number (an appport hand-off, docs/APPS.md). During a mobile call the hint is empty unless the sound
  failed to start.
- Settings > Cellular: no "Mobile calls" switch since 2026-11-27 (`settings.cellularCalls` and `POST /api/cellular/calls`
  remain for tests), the automatic APN's choice, and "Emergency calls (911) aren't supported on this phone". The fake modem's
  banner shows only while `phone-fake-modem` is on.
- Lock screen: a mobile call looks like any other call.
- Emergency screen: the reason from `/api/emergency` (no SIM, or not supported on this phone).

## Testing with a SIM (owner, about 15 minutes)

The short first-SIM test to hand to someone is at the top of `port/docs/SIM-TESTING.md` ("First SIM test, 10 minutes").
The tester version of this list, by model and country, is `port/docs/SIM-TESTING.md`. Step 11 there,
`sudo phone-cellular report`, prints all of the state below with IDs removed (`/usr/local/sbin/phone-cellular-redact`,
tested by `port/tools/test-phone-cellular-report.sh`); attach it to the "Cellular test report" issue.

Phone on the charger, unlocked, Wi-Fi on. Never dial an emergency number to test. Do not paste the IMEI, ICCID or
your number anywhere.

1. Power off, put the nano-SIM in the tray's first slot, power on. Or insert it with the phone on (tests hot insert).
2. Wait 90 s. Settings > Mobile network: SIM card "Ready" (or asks for the PIN: enter it there), the operator under
   Mobile network. If it still says No SIM after 2 minutes: `journalctl -t phone-cellular -u ModemManager -b | tail -40`.
3. In a terminal: `mmcli -m any | grep -E "state|access tech|signal|operator name|registration|carrier config"`.
   Write down access tech (lte, 5gnr), registration (home) and "carrier config" (which profile the modem chose).
4. `sudo phone-carrier-profile status` (which profile is active, read only), and
   `journalctl -t phone-cellular -b | grep -i profile` (whether the modem chose it or phone-carrier-profile did).
5. Data: turn Wi-Fi off. The status bar shows bars and LTE or 5G. `ping -c 5 1.1.1.1`, open a web page,
   `ip -6 addr show` (record IPv6). Turn Wi-Fi back on.
6. Text: Messages, send "test" to your own number or a friend. Then have them reply. Record both, and send one long
   text (over 160 characters) and one with an emoji.
6a. VoLTE groundwork: `systemctl is-active 81voltd`, `mmcli -m any | grep -A3 Bearer` (is there a second bearer,
   apn "ims"?), `sudo qmicli -d qrtr://0 --imsa-get-ims-registration-status`. Record all three, and whether the texts
   in step 6 went through with Wi-Fi off.
6b. Picture and group messages (needs mobile data from step 5, Wi-Fi off): `systemctl --user is-active mmsd-tng`
   (active about a minute after Messages was opened with the SIM ready) and `~/phone/bin/phone-mms status` (record
   `service` and the `CarrierMMSC` it found; no numbers are in it). In Messages the picture button left of the text
   box turns from grey to the accent colour. Send a picture to your own number or a friend, have them send one back,
   and start a group message to two people. Record for each: sent or "Not sent", arrived or not, and how long it took.
   If nothing arrives: `journalctl --user -u mmsd-tng -n 60 --no-pager` (it can hold numbers: remove them before
   sharing).
7. Calls (expect no sound): call the phone from another phone. Record whether it rings with the caller's number,
   whether Decline works. `qmicli -d qrtr://0 --nas-get-system-info | grep -i -E "voice|ims|lte"` records what the
   network offers.
8. Settings > Mobile network: switch Mobile data off and on; switch Preferred network type to 4G and back to 5G.
9. Airplane mode on, then off: cellular comes back by itself.
10. Leave the SIM in, screen off on battery for 10 minutes, then Settings > Battery: record the drain. Send a text while
    it sleeps and note when it arrives.
10a. Wake on text or call (only on a kernel with the wake patch: `cat
    /sys/bus/rpmsg/devices/4080000.remoteproc:glink-edge.IPCRTR.-1.-1/power/wakeup` says `enabled`). Unplug the
    charger, close any ssh session, switch the screen off and wait 30 s. From another phone send a text: record how
    many seconds until the notification sounds, and whether the screen lights. Wait 1 minute, then call: record
    how long until it rings and whether it keeps ringing until you decline. Then leave it 10 more minutes and run
    `grep -E "name|IPCRTR" /sys/kernel/debug/wakeup_sources` (as root): record the event count, which is how many
    times the modem woke the phone. More than a few per minute means the idle chatter needs filtering.

Cannot be checked without a SIM: everything after "sim-missing" above, the carrier profile choice, IMS, data through
IPA, SMS over the network, idle cost while registered, wake on SMS.

## Picture and group messages (MMS, 2026-11-18)

MMS is not SMS with a bigger payload. The carrier sends a small binary SMS (a WAP push) that names a URL; the phone
downloads the message from the carrier's MMS server (the MMSC) over mobile data, and sends one by posting to the same
server. The engine is mmsd-tng 2.6.4 (`packages/mmsd`, GPL-2.0-or-later, the one Phosh and Chatty use). It speaks the
MMS encoding, resolves the MMSC over the cellular bearer and keeps a queue. Messages talks to it and owns everything
the owner sees.

| Piece | Where | What it does |
|---|---|---|
| mmsd-tng | `/usr/bin/mmsdtng`, user unit `mmsd-tng.service` (not enabled) | the MMS engine; `org.ofono.mms` on the session bus; its store is `~/.mms/modemmanager/` |
| `bin/phone-mms` | Python, Gio | turns mmsd-tng's D-Bus API into one JSON object per line: `status`, `list`, `monitor`, `send`, `delete`, `push`, `settings`, `process` |
| `shell/mms.mjs` | server | the client for the bridge, and `extract()`: a received message's parts read out of mmsd-tng's stored file by offset and length |
| `shell/messages.mjs` | server | conversations, group threads, pictures under `~/.local/share/phone/mms/<message id>/`, sending, the hand-over of notifications |
| `apps/messages` | app | pictures in the bubbles, group conversations with sender names, the picture button, several people in a new message |

How a message moves:

- In: ModemManager stores the notification as a binary SMS. `messages.mjs` already owns the modem's SMS list, so it
  hands the bytes to mmsd-tng (`PushNotify`) and removes the SMS. mmsd-tng's own SMS watching is switched off
  (`AutoProcessSMSWAP=false`, seeded by the unit's `ExecStartPre` and set again by the server) so two readers never race
  for the same SMS. mmsd-tng downloads the message and announces it; the server copies the text into the body and the
  pictures into its own folder, then deletes mmsd-tng's copy. If mmsd-tng cannot take a notification, the SMS stays on
  the modem and is offered again at the next pass; after 10 minutes it becomes a text that says a picture message
  could not be fetched.
- Out: a message to more than one person, or with a picture, is an MMS. The app shrinks each picture to a JPEG (at
  most 4, about 950 KB in all; mmsd-tng's own ceiling is 1.1 MB and carriers drop larger ones silently). The server
  checks it like a text (SIM ready, rate limit, Confirm it's you for anything but the app), stores it as "sending" and
  calls `SendMessage`. It turns to "Sent" or "Not sent" when mmsd-tng reports the result; "Try again" queues it anew.
- Groups: a thread with `members` (everyone but us). An incoming message with other recipients than us lands in the
  thread of sender plus those recipients. Our own number comes from the modem; many SIMs do not carry it, and then a
  single other recipient is taken to be us.
- mmsd-tng runs only with a SIM: the server starts the unit the first time the SIM is ready and never before. With
  no SIM nothing extra runs. `GET /api/messages/status` says `mms: true` once mmsd-tng has a modem it can use, and the
  app's picture button and group sending follow that.
- The carrier's MMS address: mmsd-tng finds it in mobile-broadband-provider-info by the SIM's network code. A manual
  one from Settings > Mobile network > Access point replaces it.

Limits, honestly:

- UNVERIFIED with any carrier. No SIM has been in this phone. Everything from the notification to the bubble is tested
  against a fake of mmsd-tng's API (`shell/test/fake-mmsd.py` on the phone, `mockClient` in
  `shell/test/messages.test.mjs`); real mmsd-tng refuses notifications and publishes no service until the modem has a
  working SIM, so it cannot be driven end to end without one.
- mmsd-tng uses one bearer: the MMS APN has to be the same APN as mobile data. That is the case for most carriers
  today. A carrier with a separate MMS-only APN will not work.
- The format ModemManager uses for a binary SMS's bytes in `mmcli -J` is assumed to be hex. Anything else falls back
  to the "could not fetch" text, so nothing is lost silently.
- Sending takes JPEG, PNG and GIF pictures. Received video and audio play in the bubble if the browser engine can
  decode them (3GP and AMR, common in MMS, mostly cannot); other files show as a name and size with no way to open
  them yet.
- MMS needs mobile data even on Wi-Fi: carriers only serve the MMSC over their own network.

Test with no SIM (what was run):

```
node --test shell/test/messages.test.mjs                 # Mac or phone: 19 checks, 7 of them MMS
systemctl --user stop mmsd-tng                           # the fake wants the same bus name
python3 ~/phone/shell/test/fake-mmsd.py &                # prints "fake mmsd ready"
printf 'x' > /tmp/p && ~/phone/bin/phone-mms push /tmp/p   # a picture message from +1 555 010 2020 shows in Messages
printf 'G' > /tmp/p && ~/phone/bin/phone-mms push /tmp/p   # the same as a group message
kill %1                                                  # the fake removes its files
```

## Wake on text or call (2026-11-18)

Measured with no SIM on kernel 7.3.0-rc7-ovaltine+: the modem was given a network scan to answer, then the phone was
suspended with a 120 s RTC backstop. It slept the full 120 s and woke on the RTC alarm; the scan answer was already
in the socket. So a call or text indication would not wake the phone either.

Cause: the glink and ipcc interrupts are `IRQF_NO_SUSPEND`, so the kernel receives the QRTR packet in s2idle, but
nothing reports a wakeup event and user space stays frozen. Mainline has no wakeup call on this path.

Fix, in kernel #188 since 2026-11-19 and passing the no-SIM wake test (three runs resumed 32 to 41 s after suspend, when the scan answer came; 123 s before) (`port/kernel/drafts/modem-wake/`, with NOTES.md and the test script): the modem's IPCRTR
device becomes a wakeup source, switched on by `/etc/udev/rules.d/84-phone-modem-wake.rules`. A QRTR data packet from
the modem then ends the suspend and holds the phone awake 2 s. To switch it off:
`echo disabled > /sys/bus/rpmsg/devices/4080000.remoteproc:glink-edge.IPCRTR.-1.-1/power/wakeup`.

The rest is already there and needs no change: phone-server watches ModemManager for texts (`shell/messages.mjs`)
and calls (`shell/cellular.mjs`), an incoming call takes a sleep inhibitor, lights the screen and rings
(`ringFor` in `shell/calls.mjs`), and after a wake that is not the RTC alarm idled waits 20 s (`dozeAwake`) before
it suspends again. None of that has run with a SIM.

Open: whether the wake also works from the SoC's deepest sleep (the ipcc interrupt has no PDC route), and how chatty
a registered modem is. Data on an open bearer (IPA interrupt, for example IMS traffic) is not covered.

## Risks (honest list)

1. VoLTE: on US carriers (no 3G fallback) a call needs IMS registered first (81voltd, untested). Call sound is built and proven only in loopback; whether the modem joins the voice session on a live call is unknown ("Call audio").
2. Carrier profile: the big US carriers' profiles are not in the modem's cache yet; the modem should swap one in from
   the firmware folder by itself (see "Carrier profiles"); if it does not, it runs on a default profile. Data and SMS usually still work; VoLTE and some bands may not.
3. SMS over IMS only carriers (some 5G-era MVNOs): texts fail without IMS.
4. The IPA data path has never moved a packet on this kernel (IPA v5.1 for SM8450 is still under review upstream).
5. Wake on SMS or call with the screen off is not there until the kernel patch from #228 is in: texts arrive at the
   next wake. With the patch, how often a registered modem wakes the phone is unknown (tester step 10a).
6. MVNOs that register as roaming: data stays off until Data roaming is switched on.
7. The modem now boots at every boot. The QRTR HELLO race is fixed in the kernel (patch 0059); in the 5 boots
   the journal still holds (2026-11-18) every modem start was clean: 0 `failed to announce new service`, 0 retries, 0 DOG
   crashes. The user-space retry stays as a guard.

## Manual commands

`sudo phone-cellular status | up [APN] | down | pin | roaming on|off | sms ...` still work (see the top of the script).
`down` stops ModemManager and parks the modem until the next boot or `up`. When done with a manual session, nothing
needs undoing: phone-cellular.service owns the normal state.
