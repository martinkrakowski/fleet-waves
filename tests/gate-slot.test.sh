#!/bin/sh
# Tests for bin/gate-slot. Real flock(1) on lock files in a temp dir; nothing touches /tmp's
# shared slot files. Skips (exit 0) when flock is not installed, as on stock macOS.
# Run it as `sh`, `dash` or `zsh tests/gate-slot.test.sh`.
set -u
[ -n "${ZSH_VERSION:-}" ] && emulate sh
here=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT=$here/bin/gate-slot
if ! command -v flock >/dev/null 2>&1; then
  echo 'skip gate-slot tests: flock is not installed'
  exit 0
fi
T=$(mktemp -d "${TMPDIR:-/tmp}/gate-slot-test.XXXXXX") || exit 1
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
holder=''
finish() {
  [ -n "$holder" ] && kill "$holder" 2>/dev/null
  rm -rf "$T"
}
trap finish EXIT
# No check below depends on how fast the host is: a test waits for the state it needs, and the
# limit only ends a run in which that state never comes. That is a failure of its own.
wait_for() { # <command>: until it succeeds, at most 120 s
  n=0
  until eval "$1"; do
    [ "$n" -lt 1200 ] || { bad "waited 120 s in vain for: $1"; return 1; }
    n=$((n + 1))
    sleep 0.1 2>/dev/null || sleep 1
  done
}
# hold: takes slot 1 in the background and keeps it until `release`, never for a fixed time.
# It gives the slot up when the folder of this test is gone.
cat > "$T/keep" <<'KEEP'
#!/bin/sh
: > "$1/held"
while [ -d "$1" ] && [ ! -e "$1/release" ]; do sleep 0.1 2>/dev/null || sleep 1; done
KEEP
hold() {
  rm -f "$T/held" "$T/release"
  flock "$T/fleet-v2-gate-slot.1" sh "$T/keep" "$T" &
  holder=$!
  wait_for '[ -e "$T/held" ]' || bad 'the test could not take the slot'
}
release() {
  : > "$T/release"
  wait "$holder" 2>/dev/null
  holder=''
}
# A sleep that records its argument first: gate-slot sleeps only when no slot is free.
mkdir "$T/logged"
printf '#!/bin/sh\nprintf "%%s\\n" "$1" >> "%s/sleeps"\nexec "%s" "$@"\n' "$T" "$(command -v sleep)" > "$T/logged/sleep"
chmod +x "$T/logged/sleep"
run() { env FLEET_V2_GATE_LOCK_DIR="$T" FLEET_V2_GATE_POLL_SECONDS=1 "$@"; }

# Usage and setup errors exit 2 and run nothing.
sh "$SCRIPT" >/dev/null 2>&1; [ $? -eq 2 ] && ok 'no command is a usage error' || bad 'no command is a usage error'
for v in 0 abc 07 -1; do
  rm -f "$T/ran"
  run env FLEET_V2_GATE_SLOTS=$v sh "$SCRIPT" touch "$T/ran" >/dev/null 2>&1
  rc=$?
  if [ $rc -eq 2 ] && [ ! -e "$T/ran" ]; then ok "slots '$v' refused"; else bad "slots '$v' refused (rc $rc)"; fi
done
out=$(run env FLEET_V2_GATE_SLOTS= sh "$SCRIPT" sh -c 'echo "$FLEET_V2_GATE_SLOT"')
[ "$out" = 1 ] && ok 'an empty slot count means the default' || bad "an empty slot count means the default ($out)"
for v in x 0 00 05; do
  env FLEET_V2_GATE_POLL_SECONDS=$v FLEET_V2_GATE_LOCK_DIR="$T" sh "$SCRIPT" true >/dev/null 2>&1
  [ $? -eq 2 ] && ok "poll interval '$v' refused" || bad "poll interval '$v' refused"
done
FLEET_V2_GATE_LOCK_DIR=$T/missing sh "$SCRIPT" true >/dev/null 2>&1
[ $? -eq 2 ] && ok 'a missing lock dir is refused' || bad 'a missing lock dir is refused'

# The command runs with its arguments intact and its exit code is returned unchanged.
out=$(run sh "$SCRIPT" printf '%s|' 'a b' "c'd" 2>&1)
[ "$out" = "a b|c'd|" ] && ok 'arguments pass through intact' || bad "arguments pass through intact ($out)"
run sh "$SCRIPT" sh -c 'exit 7' >/dev/null 2>&1
[ $? -eq 7 ] && ok 'exit code is returned unchanged' || bad 'exit code is returned unchanged'

# The slot number and TMPDIR reach the command.
out=$(run env FLEET_V2_GATE_SLOTS=3 sh "$SCRIPT" sh -c 'echo "$FLEET_V2_GATE_SLOT"')
[ "$out" = 1 ] && ok 'the first free slot is taken' || bad "the first free slot is taken ($out)"
mkdir "$T/tmp"
out=$(run env FLEET_V2_GATE_TMPDIR=$T/tmp sh "$SCRIPT" sh -c 'echo "$TMPDIR"')
[ "$out" = "$T/tmp" ] && ok 'FLEET_V2_GATE_TMPDIR becomes TMPDIR' || bad "FLEET_V2_GATE_TMPDIR becomes TMPDIR ($out)"

# A held slot is skipped; with every slot held the command waits until one is released.
hold
out=$(run env FLEET_V2_GATE_SLOTS=2 sh "$SCRIPT" sh -c 'echo "$FLEET_V2_GATE_SLOT"')
[ "$out" = 2 ] && ok 'a held slot is skipped' || bad "a held slot is skipped ($out)"
rm -f "$T/sleeps" "$T/out"
run env PATH="$T/logged:$PATH" FLEET_V2_GATE_SLOTS=1 sh "$SCRIPT" sh -c 'echo "$FLEET_V2_GATE_SLOT"' > "$T/out" &
waiter=$!
wait_for '[ -s "$T/sleeps" ]'
early=$(cat "$T/out")
release
wait "$waiter"
if [ -s "$T/sleeps" ] && [ -z "$early" ] && [ "$(cat "$T/out")" = 1 ]; then ok 'a full host waits for a released slot'; else bad "a full host waits for a released slot (before the release: '$early', after it: '$(cat "$T/out")')"; fi

# The slot is held for the command's whole life: a second caller cannot take it meanwhile.
rm -f "$T/held" "$T/release"
run env FLEET_V2_GATE_SLOTS=1 sh "$SCRIPT" sh "$T/keep" "$T" &
holder=$!
wait_for '[ -e "$T/held" ]' || bad 'the command did not start'
if flock -n "$T/fleet-v2-gate-slot.1" true; then bad 'the slot is held while the command runs'; else ok 'the slot is held while the command runs'; fi
release

# The wait is bounded: with every slot held past the limit the script exits 75 with the fixed
# line and never runs the command; a slot that frees within the limit still runs it unchanged.
for v in x 0 00 05; do
  run env FLEET_V2_GATE_WAIT_MAX_SECONDS=$v sh "$SCRIPT" true >/dev/null 2>&1
  [ $? -eq 2 ] && ok "wait limit '$v' refused" || bad "wait limit '$v' refused"
done
hold
rm -f "$T/ran"
run env FLEET_V2_GATE_SLOTS=1 FLEET_V2_GATE_WAIT_MAX_SECONDS=2 sh "$SCRIPT" touch "$T/ran" 2>"$T/err"
rc=$?
if [ $rc -eq 75 ] && [ ! -e "$T/ran" ] && [ "$(cat "$T/err")" = 'gate-slot: no slot within the wait limit' ]; then
  ok 'a full host past the wait limit exits 75 with the fixed line and runs nothing'
else
  bad "a full host past the wait limit exits 75 with the fixed line and runs nothing (rc $rc)"
fi
rm -f "$T/sleeps"
run env PATH="$T/logged:$PATH" FLEET_V2_GATE_SLOTS=1 FLEET_V2_GATE_WAIT_MAX_SECONDS=300 sh "$SCRIPT" sh -c 'exit 7' >/dev/null 2>&1 &
waiter=$!
wait_for '[ -s "$T/sleeps" ]'
release
wait "$waiter"
[ $? -eq 7 ] && [ -s "$T/sleeps" ] && ok 'a slot freed within the wait limit runs the command, exit code unchanged' || bad 'a slot freed within the wait limit runs the command, exit code unchanged'

# A wait limit shorter than the poll interval is honoured, not rounded up to a full poll.
hold
rm -f "$T/sleeps"
env PATH="$T/logged:$PATH" FLEET_V2_GATE_LOCK_DIR="$T" FLEET_V2_GATE_POLL_SECONDS=6 FLEET_V2_GATE_SLOTS=1 FLEET_V2_GATE_WAIT_MAX_SECONDS=1 sh "$SCRIPT" true >/dev/null 2>&1
rc=$?
slept=$(cat "$T/sleeps")
if [ $rc -eq 75 ] && [ "$slept" = 1 ]; then ok 'a wait limit below the poll interval is not rounded up'; else bad "a wait limit below the poll interval is not rounded up (rc $rc, slept: $slept)"; fi
release

# Metrics: off by default, one line per acquisition or timeout, never an argument, never fatal.
M=$T/metrics.jsonl
run sh "$SCRIPT" true >/dev/null 2>&1
[ ! -e "$M" ] && ok 'writes nothing when the metrics file is not set' || bad 'writes nothing when the metrics file is not set'
run env FLEET_V2_GATE_SLOTS= FLEET_V2_GATE_METRICS_FILE="$M" sh "$SCRIPT" sh -c 'exit 3' secret-argument >/dev/null 2>&1
rc=$?
wait_for '[ -s "$M" ]'
if [ $rc -eq 3 ] && [ "$(wc -l < "$M")" -eq 1 ] && grep -q '"outcome":"acquired","waitedSeconds":[0-9]*,"slot":[1-9],"slots":8,' "$M"; then
  ok 'records one line with the wait and the slot'
else bad "records one line with the wait and the slot (rc $rc)"; fi
if grep -q 'secret-argument' "$M" || ! grep -q '"command":"sh"}' "$M"; then bad 'never records arguments beyond the command name'; else ok 'never records arguments beyond the command name'; fi
: > "$M"
hold
run env FLEET_V2_GATE_METRICS_FILE="$M" FLEET_V2_GATE_SLOTS=1 FLEET_V2_GATE_WAIT_MAX_SECONDS=1 sh "$SCRIPT" true >/dev/null 2>&1
rc=$?
wait_for '[ -s "$M" ]'
if [ $rc -eq 75 ] && grep -q '"outcome":"timeout","waitedSeconds":[1-9][0-9]*,"slot":null' "$M"; then
  ok 'records a timeout line and still exits 75'
else bad "records a timeout line and still exits 75 (rc $rc)"; fi
release
: > "$T/target"
ln -s "$T/target" "$T/link"
rm -f "$T/ran"
run env FLEET_V2_GATE_METRICS_FILE="$T/link" sh "$SCRIPT" touch "$T/ran" >/dev/null 2>&1
if [ -e "$T/ran" ] && [ ! -s "$T/target" ]; then ok 'skips a link and still runs the command'; else bad 'skips a link and still runs the command'; fi
rm -f "$T/ran"
run env FLEET_V2_GATE_METRICS_FILE="$T/no/such/file" sh "$SCRIPT" touch "$T/ran" >/dev/null 2>"$T/err"
if [ $? -eq 0 ] && [ -e "$T/ran" ] && [ ! -s "$T/err" ]; then ok 'an unwritable target is silent'; else bad 'an unwritable target is silent'; fi

# A stalled recording never delays the command or keeps its slot.
mkdir "$T/slow"
cat > "$T/slow/awk" <<SLOW
#!/bin/sh
: > "$T/stalled"
n=0
while [ -d "$T" ] && [ ! -e "$T/go-on" ] && [ "\$n" -lt 600 ]; do sleep 0.1 2>/dev/null || sleep 1; n=\$((n + 1)); done
: > "$T/stall-over"
SLOW
chmod +x "$T/slow/awk"
out=$(run env PATH="$T/slow:$PATH" FLEET_V2_GATE_METRICS_FILE="$T/m2" FLEET_V2_GATE_SLOTS=20 sh "$SCRIPT" echo ran 2>&1)
over=no
[ ! -e "$T/stall-over" ] || over=yes
wait_for '[ -e "$T/stalled" ]' || over='never stalled'
if [ "$out" = ran ] && [ "$over" = no ]; then ok 'a stalled write does not delay the command'; else bad "a stalled write does not delay the command ($out, stall over: $over)"; fi
: > "$T/go-on"

# Printable names are kept as they are; anything that would break the line is masked.
for n in 'check$fast' 'a"b' 'a\b'; do printf '#!/bin/sh\nexit 0\n' > "$T/$n"; chmod +x "$T/$n"; done
: > "$M"
for n in 'check$fast' 'a"b' 'a\b'; do run env FLEET_V2_GATE_METRICS_FILE="$M" FLEET_V2_GATE_SLOTS=20 sh "$SCRIPT" "$T/$n" >/dev/null 2>&1; done
wait_for '[ "$(wc -l < "$M")" -ge 3 ]'
if grep -qF '"command":"check$fast"}' "$M" && [ "$(grep -c '"command":"unprintable"}' "$M")" -eq 2 ]; then ok 'keeps a printable name and masks a quote or backslash'; else bad 'keeps a printable name and masks a quote or backslash'; fi

[ "$fails" -eq 0 ] && echo 'gate-slot: all tests passed' || echo "gate-slot: $fails failure(s)"
[ "$fails" -eq 0 ]
