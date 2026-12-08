#!/bin/sh
# lock-guard.sh [--restart]: check that the server refuses apps and views while the phone is
# locked (docs/API.md, "Lock screen"). On the phone: sh ~/phone/shell/test/lock-guard.sh
# It locks the phone for a moment (the lock screen shows, one thud haptic), then puts back the
# state it found; with the screen off it leaves the phone locked. Refused calls do nothing, and
# the unlocked half only sends calls that fail their own checks, so no app or view opens.
# --restart also restarts phone-server while locked and checks the lock survived (only when the
# owner is not using the phone). With a lock screen PIN set, give it as PIN=1234 or the unlocked
# half is skipped. Exit status: the number of failed checks.
TOK=""; [ -r "${PHONE_API_HEADER:-/run/user/1000/phone-api-header}" ] && TOK="-H @${PHONE_API_HEADER:-/run/user/1000/phone-api-header}"   # the API token (issue #840)
API=${PHONE_API:-http://127.0.0.1:7777}
RUN=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
pass=0 fail=0

code() {   # METHOD PATH [BODY]: the HTTP status
  b=${3:-}; [ -n "$b" ] || b='{}'
  if [ "$1" = GET ]; then curl -s $TOK  -o /dev/null -m 3 -w '%{http_code}' "$API$2"
  else curl -s $TOK  -o /dev/null -m 5 -w '%{http_code}' -X POST "$API$2" -H 'content-type: application/json' -d "$b"; fi
}
want() {   # WANT METHOD PATH [BODY]; WANT is a status or !423
  got=$(code "$2" "$3" "$4")
  if { [ "$1" = '!423' ] && [ "$got" != 423 ] && [ "$got" != 000 ]; } || [ "$got" = "$1" ]; then pass=$((pass + 1))
  else fail=$((fail + 1)); echo "FAIL $2 $3 ${4:-}: got $got, want $1"; fi
}
is_locked() { curl -s $TOK  -m 3 "$API/api/status" | grep -q '"locked":true'; }
says() {   # TEXT GREP: POST /api/assistant/ask {speak:false} and look for GREP in its reply
  r=$(curl -s $TOK  -m 20 -X POST "$API/api/assistant/ask" -H 'content-type: application/json' -d "{\"text\":\"$1\",\"speak\":false}")
  if echo "$r" | grep -q "$2"; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL assistant \"$1\": $r"; fi
}
check_locked() {   # WANT(true|false)
  if is_locked; then s=true; else s=false; fi
  if [ "$s" = "$1" ]; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL status locked=$s, want $1"; fi
}
has_pin() { curl -s $TOK  -m 3 "$API/api/ui-settings" | grep -q '"pin":{'; }

was_locked=false; is_locked && was_locked=true
echo "start: locked=$was_locked screen=$(cat "$RUN/phone-screen" 2>/dev/null || echo ?) pin=$(has_pin && echo yes || echo no)"

# ---- locked: refused, nothing happens ----
code POST /api/lock >/dev/null
check_locked true
want 423 POST /api/navigate '{"view":"app","app":"camera"}'
want 423 POST /api/navigate '{"view":"settings","section":"wifi"}'
want 423 POST /api/navigate '{"view":"home"}'
want 423 POST /api/navigate '{"view":"switcher"}'
want 423 POST /api/open '{"target":"terminal"}'
want 423 POST /api/open '{"app":"camera"}'
want 423 POST /api/open '{"url":"https://example.org/"}'
want 423 POST /api/windows/focus '{"id":"0x0"}'
want 423 POST /api/switcher
want 423 POST /api/tray '{"which":"notifications"}'
want 423 POST /api/tray '{"which":"controls"}'
want 423 POST /api/notifications/open '{"id":0}'
want 423 POST /api/notifications/action '{"id":0,"key":"default"}'
want 423 POST /api/notifications/settings '{"appId":"none"}'
want 423 POST /api/memory/reopen '{"id":"k-none"}'
want 423 POST /api/share/sheet '{"files":["/etc/hostname"]}'
want 423 POST /api/camera/open '{"name":"IMG_none.jpg"}'
want 423 POST /api/camera/capture
want 423 GET /api/camera/stream
want 423 POST /api/login '{"id":"none"}'
want 423 POST /api/agents/login '{"id":"none"}'
# no new agent work (issue #631); the bodies fail their own checks if the guard ever lets them through
want 423 POST /api/chat '{"prompt":" "}'
want 423 POST /api/steer '{"text":""}'
want 423 POST /api/assistant/task '{"request":""}'
says "what time is it" "It's"
says "what is in my notes folder" "Unlock the phone first"
# ---- locked: still works ----
want 200 POST /api/navigate '{"view":"lock"}'
want 200 POST /api/tray '{"which":"close"}'
want 200 GET /api/alarms
want 200 GET /api/controls
want 200 GET /api/notifications
check_locked true
if has_pin; then
  want 403 POST /api/seen
  check_locked true
fi

if [ "${1:-}" = --restart ]; then
  systemctl --user restart phone-server
  i=0; until curl -s $TOK  -m 1 -o /dev/null "$API/api/status" || [ $i -ge 30 ]; do sleep 0.5; i=$((i + 1)); done
  check_locked true
  want 423 POST /api/navigate '{"view":"settings"}'
fi

# ---- unlocked: the guard lets calls through (each one fails its own check) ----
if has_pin && [ -z "${PIN:-}" ]; then
  echo "PIN set and no PIN=...: unlocked half skipped, phone left locked"
else
  want 200 POST /api/seen "$( [ -n "${PIN:-}" ] && echo "{\"pin\":\"$PIN\"}" || echo '{}')"
  check_locked false
  want 400 POST /api/navigate '{"view":"bogus"}'
  want '!423' POST /api/open '{}'
  want '!423' POST /api/windows/focus '{"id":"0x0"}'
  want '!423' POST /api/tray '{"which":"bogus"}'
  want '!423' POST /api/notifications/open '{"id":0}'
  want '!423' POST /api/notifications/action '{"id":0,"key":"none"}'
  want '!423' POST /api/memory/reopen '{"id":"k-none"}'
  want '!423' POST /api/share/sheet '{"files":[]}'
  want '!423' POST /api/camera/open '{"name":"none"}'
  want '!423' POST /api/login '{"id":"none"}'
  want '!423' POST /api/chat '{"prompt":" "}'
  want '!423' POST /api/steer '{"text":""}'
  want '!423' POST /api/assistant/task '{"request":""}'
  # put back what was there; a dark screen stays locked (what the power key would have done)
  if [ "$was_locked" = true ] || [ "$(cat "$RUN/phone-screen" 2>/dev/null)" != on ]; then code POST /api/lock >/dev/null; fi
fi
echo "lock-guard: $pass passed, $fail failed (end: locked=$(is_locked && echo true || echo false))"
exit $fail
