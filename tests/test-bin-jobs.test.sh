#!/bin/sh
# Tests for FLEET_TEST_BIN_JOBS in scripts/test-bin.sh: a copy of the script runs small made-up
# test files in a temp checkout, so no real test file is run from here. Overlap is proved with
# files that wait for each other, not with sleeps.
# Run it as `sh`, `dash` or `zsh tests/test-bin-jobs.test.sh`.
set -u
[ -n "${ZSH_VERSION:-}" ] && emulate sh
here=$(cd "$(dirname "$0")/.." && pwd)
RUNSH=${TBJ_TEST_SH:-sh}
T=$(mktemp -d "${TMPDIR:-/tmp}/test-bin-jobs-test.XXXXXX") || exit 1
bystander=''
finish() {
  [ -n "$bystander" ] && kill "$bystander" 2>/dev/null
  rm -rf "$T"
}
trap finish EXIT
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; sed 's/^/    /' "$T/o" "$T/e" 2>/dev/null; fails=$((fails + 1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

R=$T/repo
mkdir -p "$R/scripts" "$R/bin" "$T/tmp"
cp "$here/scripts/test-bin.sh" "$here"/scripts/*-hash.txt "$R/scripts/"
cp "$here/bin/ocm-run" "$here/bin/agy-run" "$here/bin/gate-slot" "$here/bin/gate-sandbox" "$R/bin/"
export T
fresh() { rm -rf "$R/tests" "$T/log" "$T/mark"; mkdir "$R/tests" "$T/mark"; : > "$T/log"; : > "$R/scripts/test-bin-timings.txt"; }
fake() { cat > "$R/tests/$1.test.sh"; } # the body comes on stdin
# run <jobs, or - for unset> [args...]
run() {
  j=$1
  shift
  if [ "$j" = - ]; then
    (unset FLEET_TEST_BIN_JOBS; TMPDIR=$T/tmp "$RUNSH" "$R/scripts/test-bin.sh" "$@") > "$T/o" 2> "$T/e"
  else
    FLEET_TEST_BIN_JOBS=$j TMPDIR=$T/tmp "$RUNSH" "$R/scripts/test-bin.sh" "$@" > "$T/o" 2> "$T/e"
  fi
  rc=$?
}
# wait_for <file>: up to 20 s
wait_for() { w=0; while [ ! -e "$1" ] && [ "$w" -lt 200 ]; do sleep 0.1 2>/dev/null || sleep 1; w=$((w + 1)); done; [ -e "$1" ]; }

# --- the default is the serial run
fresh
fake a <<'X'
echo a >> "$T/log"; echo out-a
X
fake b <<'X'
echo b >> "$T/log"; exit 7
X
fake c <<'X'
echo c >> "$T/log"
X
for j in - 1 ''; do
  : > "$T/log"
  run "$j"
  check "jobs '$j': serial, stops at the first failure with its exit code" \
    '[ "$rc" = 7 ] && [ "$(tr "\n" " " < "$T/log")" = "a b " ] && [ "$(sed "/^test-bin: pin ok /d" "$T/o" | tr "\n" " ")" = "== tests/a.test.sh out-a == tests/b.test.sh " ]'
done
for j in 0 17 02 x -1 '2 3' 100; do
  : > "$T/log"
  run "$j"
  check "jobs '$j' is a usage error (2) and runs nothing" '[ "$rc" = 2 ] && grep -q "^usage:" "$T/e" && [ ! -s "$T/log" ]'
done

# --- parallel: every file runs once, also after a failure; the first failure in serial order
# --- gives the exit code, even when a later file fails first
fake d <<'X'
echo d >> "$T/log"; : > "$T/mark/d"; echo d-one; echo d-two >&2; exit 5
X
fake b <<'X'
i=0; while [ ! -e "$T/mark/d" ] && [ "$i" -lt 200 ]; do sleep 0.1; i=$((i + 1)); done
echo b >> "$T/log"; echo b-one; echo b-two; exit 7
X
: > "$T/log"
run 2
check 'every file runs exactly once, also after a failure' '[ "$(sort "$T/log" | tr "\n" " ")" = "a b c d " ]'
check 'the exit code is that of the first failing file in serial order' '[ "$rc" = 7 ]'
check 'each output is whole and in one piece, the failures last' \
  '[ "$(sed -n "/^== /,\$p" "$T/o" | tr "\n" " ")" = "== tests/a.test.sh out-a == tests/c.test.sh == tests/b.test.sh b-one b-two test-bin: FAILED tests/b.test.sh (exit 7) == tests/d.test.sh d-one d-two test-bin: FAILED tests/d.test.sh (exit 5) " ]'
check 'the failed files are named on stderr' 'grep -qx "test-bin: 2 test file(s) passed; failed: tests/b.test.sh tests/d.test.sh" "$T/e"'

# --- a worker that dies leaves a missing result: a failure, and the other files still run
fresh
fake a <<'X'
echo a >> "$T/log"; kill -KILL "$PPID"
X
for n in b c d; do echo "echo $n >> \"\$T/log\"" | fake "$n"; done
run 2
check 'a file whose worker was killed is a failure with exit 1' '[ "$rc" = 1 ] && grep -qx "test-bin: FAILED tests/a.test.sh (no result was recorded)" "$T/o"'
check 'the other worker still runs every other file' '[ "$(sort "$T/log" | tr "\n" " ")" = "a b c d " ]'
fake b <<'X'
echo b >> "$T/log"; kill -KILL "$PPID"
X
: > "$T/log"
run 2
check 'files that no worker reached are failures too' '[ "$rc" = 1 ] && [ "$(grep -c "no result was recorded" "$T/o")" = 4 ]'

# --- a recorded status that is no exit code (0 to 255) is a missing result, never a pass
for v in 256 512 00 007 -1 0x 99999999999999999999; do
  fresh
  fake a <<X
echo '$v' > "\$(echo "\$TMPDIR"/test-bin.*)/a.test.sh.status"; kill -KILL "\$PPID"
X
  echo : | fake b
  run 2
  check "a recorded status of '$v' is a failure with exit 1" '[ "$rc" = 1 ] && grep -qx "test-bin: FAILED tests/a.test.sh (no result was recorded)" "$T/o"'
done
fresh
echo 'exit 255' | fake a
run 2
check 'exit code 255 is passed on' '[ "$rc" = 255 ]'

# --- a file name with a shell pattern character is refused before anything runs
for n in 'a*' 'a?' 'a[b]' 'a\b'; do
  fresh
  echo 'echo ab >> "$T/log"' | fake ab
  echo 'echo odd >> "$T/log"' | fake "$n"
  for j in - 2; do
    run "$j"
    check "jobs '$j': the file name '$n' is refused with exit 1, nothing runs" '[ "$rc" = 1 ] && grep -q "shell pattern character" "$T/e" && [ ! -s "$T/log" ]'
  done
done

# --- files really overlap, never more than the limit, and the longest starts first
fresh
for n in a b; do
  other=b; [ "$n" = b ] && other=a
  fake "$n" <<X
: > "\$T/mark/$n"
i=0; while [ ! -e "\$T/mark/$other" ] && [ "\$i" -lt 200 ]; do sleep 0.1; i=\$((i + 1)); done
[ -e "\$T/mark/$other" ]
X
done
run 2
check 'two files that wait for each other both pass with 2 jobs' '[ "$rc" = 0 ] && grep -qx "test-bin: 2 test file(s) passed" "$T/o"'

fresh
# Each file holds a mark while it runs and logs how many marks it sees.
for n in a b c d e gate-slot s1-replay; do
  fake "$n" <<X
: > "\$T/mark/$n"
sleep 0.3
echo \$(ls "\$T/mark") >> "\$T/log" # one write, so lines never mix
sleep 0.3
rm "\$T/mark/$n"
X
done
run 3
check 'no more files overlap than the limit' '[ "$rc" = 0 ] && [ "$(wc -l < "$T/log" | tr -d " ")" = 7 ] && awk "NF > 3 { bad = 1 } NF > 1 { many = 1 } END { exit !(many && !bad) }" "$T/log"'
check 'a file in ALONE_TESTS overlaps nothing' '[ "$(grep "gate-slot\|s1-replay" "$T/log" | sort | tr -d " " | tr "\n" " ")" = "gate-slot s1-replay " ]'

fresh
for n in a b c d; do echo "echo $n >> \"\$T/log\"" | fake "$n"; done
printf 'tests/a.test.sh 5 5\ntests/b.test.sh 90 90\ntests/d.test.sh 70 70\n' > "$R/scripts/test-bin-timings.txt"
# One worker at a time shows the order: the second is held in the longest file until c has run.
fake b <<'X'
echo b >> "$T/log"; i=0; while ! grep -q a "$T/log" && [ "$i" -lt 200 ]; do sleep 0.1; i=$((i + 1)); done
X
run 2
check 'the longest file is taken first, an unknown one counts as 60 seconds' '[ "$rc" = 0 ] && [ "$(grep -v b "$T/log" | tr "\n" " ")" = "d c a " ]'

# --- with --shard: only that shard's files run
run - --shard 1/2 --list
want=$(sort "$T/o")
run 2 --shard 1/2
check '--shard with jobs runs exactly the files of that shard' '[ "$rc" = 0 ] && [ "$(sed -n "s/^== //p" "$T/o" | sort)" = "$want" ]'

# --- the setting does not reach a test
fresh
fake a <<'X'
[ -z "${FLEET_TEST_BIN_JOBS+set}" ]
X
run 2
check 'the setting is not passed on to the tests' '[ "$rc" = 0 ]'

# --- a signal stops the whole tree this run started, and nothing else
fresh
fake a <<'X'
trap '' TERM
sleep 300 &
echo $! > "$T/mark/a.sleep"
sh -c 'trap "" TERM; echo $$ > "$T/mark/a.deep"; : > "$T/mark/a.ready"; while :; do sleep 1; done' &
wait
X
fake b <<'X'
trap 'echo cleaned > "$T/log"; exit 1' TERM
sleep 300 &
echo $! > "$T/mark/b.sleep"; : > "$T/mark/b.ready"
wait
X
fake c <<'X'
: > "$T/mark/c.ran"
X
printf 'tests/c.test.sh 1 1\n' > "$R/scripts/test-bin-timings.txt"
sleep 300 &
bystander=$!
FLEET_TEST_BIN_JOBS=2 TMPDIR=$T/tmp "$RUNSH" "$R/scripts/test-bin.sh" > "$T/o" 2> "$T/e" &
main=$!
wait_for "$T/mark/a.ready"; wait_for "$T/mark/b.ready"
kill -TERM "$main"
wait "$main"
rc=$?
alive=''
# A killed process stays visible until its new parent has collected it, so give each one up to 5 s.
for p in $(cat "$T/mark/a.sleep" "$T/mark/a.deep" "$T/mark/b.sleep"); do
  n=0
  while kill -0 "$p" 2>/dev/null && [ "$n" -lt 50 ]; do n=$((n+1)); sleep 0.1; done
  kill -0 "$p" 2>/dev/null && alive="$alive $p"
done
check 'TERM: exit 143, and no file is started after it' '[ "$rc" = 143 ] && [ ! -e "$T/mark/c.ran" ]'
check 'TERM: the descendants are gone, also one that ignores TERM' '[ "$(cat "$T"/mark/*.sleep "$T/mark/a.deep" | wc -l | tr -d " ")" = 3 ] && [ -z "$alive" ]'
check 'TERM: a test that traps it can clean up' 'grep -qx cleaned "$T/log"'
check 'TERM: a process this run did not start is left alone' 'kill -0 "$bystander" 2>/dev/null'
check 'no run leaves its work directory behind' '[ -z "$(ls "$T/tmp")" ]'

# --- the list in the real script
sed -n "/^ALONE_TESTS='\$/,/^'\$/p" "$here/scripts/test-bin.sh" | sed '1d;$d' > "$T/alone"
stale=0
while read -r path reason; do
  { [ -f "$here/$path" ] && [ -n "$reason" ]; } || stale=1
done < "$T/alone"
check 'every ALONE_TESTS line names an existing test file and a reason' '[ -s "$T/alone" ] && [ "$stale" = 0 ]'

echo
echo "$fails failed"
[ "$fails" = 0 ]
