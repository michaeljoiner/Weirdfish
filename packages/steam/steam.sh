#!/bin/bash
# SPDX-License-Identifier: MIT
# steam: start Valve's native arm64 Steam client, downloading it from Valve on the first launch.
#
# The package ships no Valve files. The first time, this tells the user that Steam is Valve software under the
# Steam Subscriber Agreement, downloads Valve's launcher tarball (for the agreement text) and Valve's arm64 client
# from Valve's servers, checks both against the sha256 pinned at package build time, and unpacks the client into
# ~/.local/share/Steam. The client then updates itself from Valve. Afterwards it keeps the ~/.steam links the
# client needs and restarts it when it exits asking to be restarted after an update (as omarchy's wrapper does).
set -euo pipefail

launcher_url=@LAUNCHER_URL@
launcher_sha256=@LAUNCHER_SHA256@
client_url=@CLIENT_URL@
client_sha256=@CLIENT_SHA256@
restart_status=42   # the exit status Steam uses to ask to be started again

say() { # a notice the phone shows (notification), and on stderr for a terminal
  echo "steam: $1${2:+: $2}" >&2
  if command -v notify >/dev/null; then notify --app steam "$1" "${2:-}" >/dev/null 2>&1 || true
  elif command -v notify-send >/dev/null; then notify-send -a Steam "$1" "${2:-}" 2>/dev/null || true; fi
}
fail() { say "$1" "$2"; exit 1; }

[[ $(id -u) != 0 ]] || fail "Steam cannot run as root" "Start it as your own user."

steamroot=$(readlink -e "$HOME/.steam/steam" || true)
if [[ -z $steamroot || ! -x $steamroot/steamrtarm64/steam ]]; then
  steamroot=${XDG_DATA_HOME:-$HOME/.local/share}/Steam
  if [[ ! -x $steamroot/steamrtarm64/steam ]]; then
    say "Downloading Steam from Valve" \
      "Steam is Valve software under the Steam Subscriber Agreement (store.steampowered.com/subscriber_agreement). It is downloaded from Valve now, not shipped with this phone."
    cache=${XDG_CACHE_HOME:-$HOME/.cache}/steam-download
    mkdir -p "$cache"
    fetch() { # URL SHA256 FILE
      local f=$cache/$3
      if [[ ! -s $f ]] || ! echo "$2  $f" | sha256sum -c --status; then
        local code
        code=$(curl -sS -L --retry 3 --connect-timeout 20 -w '%{http_code}' -o "$f.part" "$1") || code=000
        case $code in
          200) ;;
          000) rm -f "$f.part"; fail "Steam download failed" "No connection to Valve's servers. Check the internet connection and open Steam again." ;;
          *) rm -f "$f.part"; fail "Steam download failed" "Valve's server answered $code for $3: it may no longer serve this version, then this phone needs an update of its steam package." ;;
        esac
        mv "$f.part" "$f"
      fi
      echo "$2  $f" | sha256sum -c --status \
        || { rm -f "$f"; fail "Steam download did not match" "$3 from Valve has an unexpected checksum, so it was not used. Valve may have replaced it: this phone needs an update of its steam package."; }
    }
    fetch "$launcher_url" "$launcher_sha256" steam-launcher.tar.gz
    fetch "$client_url" "$client_sha256" steam-client-arm64.zip
    (umask 077 && mkdir -p "$steamroot")
    bsdtar -xf "$cache/steam-client-arm64.zip" -C "$steamroot" steamrtarm64/steam \
      || fail "Steam could not be unpacked" "The client archive from Valve did not contain steamrtarm64/steam."
    chmod 755 "$steamroot/steamrtarm64" "$steamroot/steamrtarm64/steam"
    tar -xzf "$cache/steam-launcher.tar.gz" -C "$steamroot" --strip-components=1 \
      steam-launcher/steam_subscriber_agreement.txt 2>/dev/null || true
    rm -f "$cache/steam-launcher.tar.gz" "$cache/steam-client-arm64.zip"
    say "Steam downloaded" "Valve's Steam client is starting. Its agreement: $steamroot/steam_subscriber_agreement.txt"
  fi
fi

mkdir -p "$HOME/.steam"
ln -sfn "$steamroot" "$HOME/.steam/steam"
ln -sfn "$steamroot" "$HOME/.steam/root"
# the arm64 counterpart of the sdk32/sdk64 links Valve's steam.sh makes for games loading the Steam API from ~/.steam
ln -sfn "$steamroot/linuxarm64" "$HOME/.steam/sdkarm64"

cd "$steamroot"
while :; do
  status=0
  "$steamroot/steamrtarm64/steam" "$@" || status=$?
  ((status == restart_status)) || exit "$status"
done
