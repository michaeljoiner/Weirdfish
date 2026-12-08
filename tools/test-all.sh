#!/usr/bin/env bash
# Runs every PC-side unit suite: the shell's Node tests (phone-seed/shell/test/*.test.mjs), the shell's Python tests
# (phone-seed/shell/test/*_test.py) and tools/test-*.sh. Touches nothing real and never talks to the phone.
# Needs Linux (or WSL) with bash, node 20+ and python3.   bash tools/test-all.sh [filter]
#   filter: only run suites whose path contains it.   TEST_TIMEOUT=secs per suite (default 120).
# Exit 0 only when every suite passes and none times out. Logs of failing suites go to $TEST_LOGDIR (default a tmp dir).
set -u
ROOT=$(cd "$(dirname "$0")/.." && pwd)
SEED=$ROOT/phone-seed
FILTER=${1:-}
LIMIT=${TEST_TIMEOUT:-120}
LOGDIR=${TEST_LOGDIR:-$(mktemp -d "${TMPDIR:-/tmp}/test-all.XXXXXX")}
mkdir -p "$LOGDIR"
pass=0 fail=0 hung=0 failed=()

run() { # name, dir, command...
  local name=$1 dir=$2; shift 2
  case "$name" in *"$FILTER"*) ;; *) return ;; esac
  local log=$LOGDIR/$(echo "$name" | tr '/' '_').log rc
  (cd "$dir" && timeout -k 5 "$LIMIT" "$@") >"$log" 2>&1 </dev/null
  rc=$?
  if [ $rc -eq 0 ]; then pass=$((pass+1)); printf 'ok    %s\n' "$name"
  elif [ $rc -eq 124 ] || [ $rc -eq 137 ]; then hung=$((hung+1)); failed+=("$name"); printf 'HUNG  %s (>%ss, %s)\n' "$name" "$LIMIT" "$log"
  else fail=$((fail+1)); failed+=("$name"); printf 'FAIL  %s (rc %s, %s)\n' "$name" "$rc" "$log"
  fi
}

for t in "$SEED"/shell/test/*.test.mjs; do
  run "shell/test/$(basename "$t")" "$SEED" node --test --test-reporter=tap "shell/test/$(basename "$t")"
done
# The Python tests default to the installed copies on the phone; point them at the repo's overlay instead.
OV=$ROOT/rootfs/overlay/usr/local
export PHONE_PIN=${PHONE_PIN:-$OV/sbin/phone-pin} FPJVD=${FPJVD:-$OV/sbin/fpjvd} FAKE=${FAKE:-$OV/libexec/fpjv-backend-fake}
for t in "$SEED"/shell/test/*_test.py; do
  run "shell/test/$(basename "$t")" "$SEED/shell/test" python3 "$(basename "$t")"
done
for t in "$ROOT"/tools/test-*.sh; do
  [ "$(basename "$t")" = test-all.sh ] && continue      # this runner
  run "tools/$(basename "$t")" "$ROOT" bash "tools/$(basename "$t")"
done

echo "pass $pass  fail $fail  hung $hung  (logs: $LOGDIR)"
[ ${#failed[@]} -eq 0 ] || { printf '  %s\n' "${failed[@]}"; exit 1; }
