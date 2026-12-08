# Testing a SIM card on Weirdfish

Cellular on Weirdfish has been built and checked on one phone, a North American CPH2417, without a SIM card in it.
Nobody has put a SIM in a Weirdfish phone yet. If you have a 10T running Weirdfish and a SIM you can spare, this guide
is the most useful 20 minutes you can give the project: it says what to try, in what order, and how to send the result
back without giving away who you are.

The full technical notes behind it are in [phone-seed/docs/MODEM.md](../phone-seed/docs/MODEM.md) (on the phone:
`~/phone/docs/MODEM.md`).

## First SIM test, 10 minutes

The short version, to hand to anyone with a nano-SIM. Phone on the charger, unlocked, Wi-Fi on. **Never dial an emergency
number** (the phone refuses them anyway). Write down what you see at each step.

1. Power off, SIM in the tray's first slot, power on. Wait 2 minutes.
2. Settings > Cellular: SIM card "Ready" and your carrier's name under Cellular? If it asks for the PIN, a "SIM card
   locked" notification should have appeared too: enter the PIN there. Is the signal (bars) in the status bar, on the
   home screen and over an open app?
3. Same page, Access point (APN): it should say "Automatic: <APN> (<your carrier>)". Write it down.
4. Turn Wi-Fi off. Does the status bar show LTE or 5G? Open a web page. Turn Wi-Fi back on.
5. Messages: text your own number or a friend, and get a reply.
6. Call the phone from another phone: does it ring with the caller's number? Answer. **Can you hear each other?** Try
   Speaker. End the call from the other phone.
7. Settings > Cellular > "Mobile calls" should be on. Phone app: pick "Mobile" under the keypad and call a friend. Can you
   hear each other? Switch it off again.
8. `sudo phone-cellular report > ~/cellular-report.txt` and attach the file (it removes your IDs; read it first).

Steps 6 and 7 are the big unknowns: call sound has only ever worked in the phone's own loopback test. "No sound" is a
useful answer. The full test below says more about each step.

## What does not work, and will not during your test

Read this first. These are known and not worth reporting:

- **Emergency calls do not work. Never dial an emergency number to test anything.** Keep another phone with you.
- **Call sound is untested.** The phone rings and shows the caller. The sound path (modem to earpiece, speaker and
  microphone) is built and works in the phone's own loopback test, but no real call has gone through it: you may hear
  nothing. No Mute, no Bluetooth headset, and on speaker the other side may hear an echo. Placing calls from the Phone app
  uses Settings > Cellular > "Mobile calls" (on by default). In the US a call needs VoLTE (IMS), which is untested too.
- **Picture and group messages (MMS) are untested.** They are built and may work; they have never met a carrier.
  They need mobile data (step 5), and a carrier with a separate MMS-only APN will not work.
- **One SIM at a time.** Two-slot phones work as single-SIM: whichever slot has a card is used. No eSIM.
- **A text or call should wake the sleeping phone, untested with a SIM.** The phone sleeps 5 s after the screen goes
  off. Since kernel #188 a packet from the modem wakes it (patch 0189 and the udev rule `84-phone-modem-wake.rules`;
  the rule was seen applied at a normal boot on 2026-11-20, and a modem answer woke the phone in a test with no SIM).
  Nobody has yet received a real text or call that way. If it fails, texts arrive when you next wake the phone.
- **Mobile data has never carried a packet** on this kernel. It may simply not work. That is a useful result too.
- **VoLTE (calls and texts over LTE/5G) is untested.** Carriers that only deliver texts over IMS may not deliver them.

## Which 10T you have

The model is on the box and was in stock Android under Settings > About device. On Weirdfish,
`sudo phone-cellular report` prints the line the stock bootloader passes on, for example
`bootloader: project 21842 region 3 sim ssss`.

| Model | Sold in | Status | SIM slots | Notes |
|---|---|---|---|---|
| CPH2417 | North America | the development phone; cellular checked without a SIM | the development phone reports 1 (`sim ssss`) | |
| CPH2415 | EU, UK and other countries | untested; same modem firmware release, install needs `--accept-other-build` | probably 2 (`dsds`) | no LTE B46, B48 and no n48 per OnePlus UK |
| CPH2413 | India | untested; modem firmware identical to CPH2417's | probably 2 (`dsds`) | fewer bands (below); stock Android had a region lock, effect on Weirdfish unknown |
| PGP110 | China (Ace Pro) | not supported; the install refuses it | | different hardware project (21841) |

Bands per OnePlus's spec pages and the development phone (`mmcli -m any` lists your phone's own):

- CPH2417: LTE 1, 2, 3, 4, 5, 7, 8, 12, 13, 17, 18, 19, 20, 25, 26, 28, 30, 32, 38, 39, 40, 41, 46, 48, 66, 71;
  5G n1, 2, 3, 5, 7, 8, 20, 25, 28, 30, 38, 40, 41, 48, 66, 71, 77, 78.
- CPH2415: the same without LTE 46, 48 and 5G n48.
- CPH2413: LTE 1, 2, 3, 4, 5, 7, 8, 18, 19, 20, 26, 28, 34, 38, 39, 40, 41; 5G SA n1, 3, 5, 8, 20, 28, 38, 40, 41, 77, 78.

## What to expect in your country

The modem carries Qualcomm and OnePlus carrier profiles for 94 countries. When a SIM goes in, Weirdfish looks up
the SIM's network (MCC and MNC) and makes the modem use the matching profile (`phone-carrier-profile`). You can see
what it would pick before you insert anything: `sudo phone-carrier-profile pick MCC MNC`, for example
`pick 310 260`.

- **United States.** 2G and 3G are switched off, so even a working call needs VoLTE. Profiles: T-Mobile
  (310-260, Commercial-TMO), AT&T (310-410, VoLTE-ATT), Verizon (311-480, CDMAless-Verizon), Metro has its own.
  MVNOs (Mint, Visible, Cricket and others) get their host network's profile. Prepaid networks that register as
  roaming need Data roaming switched on.
- **Canada.** Rogers, Bell and Telus profiles are already loaded in the modem.
- **EU and UK.** Expect the CPH2415. Many networks still run 2G, so texts are less likely to depend on IMS than in the US. Vodafone
  Germany is 262-02, Germany-VoLTE-Vodafone.
- **India.** Expect the CPH2413. Jio is LTE-only (405-857, Commercial-Reliance), so on Jio even texts may depend on
  IMS. Airtel and Vi are better first tests. A foreign SIM in a CPH2413 is worth one test of its own (the region lock).
- **Anywhere else.** If `pick` finds no profile for your network, the modem chooses for itself. Report that too.

## The test

Phone on the charger, unlocked, Wi-Fi on, and Weirdfish up to date. Write down what you see at each step; the report
in step 11 collects the technical side.

1. Power off, put the nano-SIM in the first slot of the tray, power on. (Or insert it with the phone on: that tests
   hot insert. Say which you did.)
2. Wait 90 s. Settings > Mobile network: the SIM card should say "Ready", or ask for the PIN (enter it there, or
   `sudo phone-cellular pin` in a terminal). The operator name shows under Mobile network. Still "No SIM" after
   2 minutes is a result: go to step 11.
3. In a terminal: `mmcli -m any | grep -E "state|access tech|signal|operator name|registration|carrier config"`, and
   `journalctl --user -u phone-server | grep "automatic APN"` (the APN the phone chose for your SIM, and what
   NetworkManager would have used).
   Note the access tech (lte, 5gnr), the registration (home or roaming) and the carrier config.
4. Carrier profile: `sudo phone-carrier-profile status` should name your carrier's profile about 2 minutes after
   boot. `journalctl -t phone-cellular -b | grep -i profile` says whether the modem picked it or Weirdfish did.
5. Data: turn Wi-Fi off. The status bar should show bars and LTE or 5G. Run `ping -c 5 1.1.1.1`, open a web page,
   and run `ip -6 addr show` (does the mobile connection have an IPv6 address?). Turn Wi-Fi back on.
6. Texts: in Messages, send "test" to your own number or a friend's, and have them reply. Send one long text (over
   160 characters) and one with an emoji. Then do it again with Wi-Fi off.
   Pictures and groups, with Wi-Fi off: wait until the picture button left of the text box is no longer grey (about
   a minute after opening Messages), send a picture, have one sent to you, and start a message to two people. For
   each, note whether it was sent, whether it arrived and roughly how long it took. `~/phone/bin/phone-mms status`
   shows the MMS address the phone found for your carrier (`CarrierMMSC`); include that line.
7. VoLTE groundwork: `systemctl is-active 81voltd`, `mmcli -m any | grep -A3 Bearer` (is there a second bearer with
   apn "ims"?) and `sudo qmicli -d qrtr://0 --imsa-get-ims-registration-status`.
8. Calls: call the phone from another phone. Does it ring and show the caller? Does Decline work? Call again and answer:
   can you hear each other, in the earpiece and on Speaker? Then check Settings > Cellular > "Mobile calls" is on,
   pick Mobile under the keypad and call out. Afterwards `journalctl --user -u phone-server | grep -E "callaudio|calls:"`
   says whether the voice path started (`callaudio: on (modem VSID 0x11c05000, ...)`) and `sudo dmesg | grep -iE
   "q6apm|voice|CMD timeout"` whether the DSP complained. If sound fails, it helps to repeat once with the ADSP's
   automatic restart off (`docs/MODEM.md` "Call audio") and send the dmesg lines.
9. Settings > Mobile network: switch Mobile data off and on, and switch Preferred network type to 4G and back to 5G.
10. Airplane mode on, then off: cellular should come back by itself. If you can spare it, leave the phone on battery
    with the screen off for 10 minutes, then check Settings > Battery for the drain.
11. The report: `sudo phone-cellular report > ~/cellular-report.txt`. It takes a few seconds and changes nothing.
12. Take the SIM out if you want to; the phone goes back to how it was. Weirdfish does not write carrier settings to
    the modem's flash (they last until the next reboot).

Two-slot phones (CPH2413, CPH2415): repeat steps 1 to 3 with the card in the second slot alone. The journal should say
`SIM tray: card only in slot 2`.

## Sending the result

Open a new issue on the project's GitHub page and pick **Cellular test report**. It asks for the model, country,
carrier, how the SIM went in, what you saw at each step, and the report.

`phone-cellular report` removes the IMEI, IMSI, ICCID, EID, phone numbers, cell IDs, location and tracking area codes,
IP and MAC addresses before printing anything. It keeps the operator name and network code (MCC-MNC), bands, signal,
registration and the carrier profile. Read the file before you paste it all the same: if you see a long number or
anything that looks like your own, replace it and say so in the issue. Never post screenshots of Settings > About,
Settings > Mobile network's SIM details, or anything showing your phone number.

What helps most, in order: whether the SIM was seen at all (step 2), whether data worked (step 5), whether texts went
both ways (step 6), then everything else. A report that says "nothing happened" with the report attached is worth
as much as one that says everything worked.
