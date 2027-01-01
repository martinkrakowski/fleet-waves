#!/bin/sh
# Runs every tests/*.test.sh via `sh`, in sorted order, stopping at the first
# failure with that test's exit code. Exits 1 when no test file matches.
# Run from the repository root or anywhere.
#
#   sh scripts/test-bin.sh                  every test file (unchanged behaviour)
#   sh scripts/test-bin.sh --shard <i>/<n>  only shard i of n (1 <= i <= n): the
#                                           files sorted bytewise (LC_ALL=C),
#                                           then balanced across the n shards by
#                                           the recorded per-file times in
#                                           scripts/test-bin-timings.txt (a
#                                           greedy split: longest first, ties
#                                           bytewise, each file to the shard
#                                           with the smallest total so far), so
#                                           each file runs in exactly one shard
#                                           of the n; a file absent from the
#                                           timings table counts as 60 seconds
#   sh scripts/test-bin.sh --shard <i>/<n> --list
#                                           print that shard's files, run nothing
#
# FLEET_TEST_BIN_JOBS=<1..16> (default 1: one after the other, exactly as above) runs up to
# that many files at once on this host, with or without --shard:
#   - the longest file starts first, by the same recorded times; the files in ALONE_TESTS
#     below run one at a time after all the others have ended;
#   - every selected file is run, also after a failure. A file without a recorded result (its
#     worker died, the disk was full) is a failure, never a pass;
#   - a line is printed as each file ends; the whole output of each file follows at the end,
#     never interleaved, the failures last;
#   - the exit code is that of the first failing file in the order the serial run uses, or 1
#     when a result is missing;
#   - on INT, TERM or HUP it stops the processes it started, found by ancestry and never by
#     name, and exits 130, 143 or 129.
#
# The runner script pin checks run in every shard (they take milliseconds), so no
# shard passes with a broken pin. A shard that selects no file exits 1, so a
# matrix wider than the test list fails loudly. A usage error exits 2.
set -eu

# Files that must not overlap any other file when FLEET_TEST_BIN_JOBS is above 1: one
# `<path> <reason>` per line. A new test belongs here when it writes inside the checkout,
# uses a fixed port, path or lock, or asserts on short wall-clock times.
ALONE_TESTS='
tests/gate-slot.test.sh asserts on 1 to 5 second waits, which a busy host stretches
tests/s1-replay.test.sh builds packages/*/dist in this checkout when it is missing, and other tests read it
tests/e2e-ssh-fixture.test.sh starts sshd on a random port in the range ocm-run.test.sh needs to stay free
'

usage() {
  echo "usage: [FLEET_TEST_BIN_JOBS=<1..16>] sh scripts/test-bin.sh [--shard <i>/<n> [--list]]" >&2
  exit 2
}

jobs=${FLEET_TEST_BIN_JOBS:-1}
case $jobs in [1-9] | 1[0-6]) ;; *) usage ;; esac
# A test that runs this script itself must not inherit the setting.
unset FLEET_TEST_BIN_JOBS

shard_i=1
shard_n=1
sharded=0
list_only=0
while [ "$#" -gt 0 ]; do
  case $1 in
    --shard)
      [ "$#" -ge 2 ] || usage
      spec=$2
      shift 2
      ;;
    --shard=*)
      spec=${1#--shard=}
      shift
      ;;
    --list)
      list_only=1
      shift
      continue
      ;;
    *)
      usage
      ;;
  esac
  [ "$sharded" = 0 ] || usage
  case $spec in
    */*) ;;
    *) usage ;;
  esac
  shard_i=${spec%%/*}
  shard_n=${spec#*/}
  case $shard_i in '' | *[!0-9]*) usage ;; *) ;; esac
  case $shard_n in '' | *[!0-9]*) usage ;; *) ;; esac
  # Reject leading zeros so "01/4" and "1/04" are not silently accepted, and keep the
  # numbers small enough for sh arithmetic.
  case $shard_i in 0?*) usage ;; *) ;; esac
  case $shard_n in 0?*) usage ;; *) ;; esac
  [ "${#shard_i}" -le 4 ] && [ "${#shard_n}" -le 4 ] || usage
  [ "$shard_n" -ge 1 ] && [ "$shard_i" -ge 1 ] && [ "$shard_i" -le "$shard_n" ] || usage
  sharded=1
done
[ "$list_only" = 0 ] || [ "$sharded" = 1 ] || usage

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

# --- runner script pins (M2): the bundled bin/ocm-run and bin/agy-run must
# --- match the hashes in scripts/*-hash.txt, or an unpinned runner ships and
# --- the onboarding doctor reports hash FAIL on every installation. The shape
# --- is the bootstrap suite's pin check: sha256 of the script compared with the
# --- first field of its hash file, and the hash file names the script.
check_pin() { # $1: script path, $2: hash file path
  script=$1
  pinfile=$2
  [ -f "$root/$pinfile" ] || { echo "test-bin: missing pin file $pinfile" >&2; return 1; }
  sum=$( (command -v sha256sum >/dev/null 2>&1 && sha256sum "$root/$script" || shasum -a 256 "$root/$script") | cut -c1-64 )
  read -r want pinjunk < "$root/$pinfile" || true
  if [ -z "$want" ] || [ "$sum" != "$want" ]; then
    echo "test-bin: pin FAIL for $script (got ${sum:-<none>}, want ${want:-<empty>})" >&2
    return 1
  fi
  # The pin line's path field must be exactly the script, not merely contain it (Grok review of L2).
  awk -v f="$script" '$2 == f { found = 1 } END { exit !found }' "$root/$pinfile" || { echo "test-bin: pin file $pinfile does not name $script" >&2; return 1; }
  echo "test-bin: pin ok $script"
  return 0
}
if [ "$list_only" = 0 ]; then
  check_pin bin/ocm-run scripts/ocm-run-hash.txt
  check_pin bin/agy-run scripts/agy-run-hash.txt
  check_pin bin/gate-slot scripts/gate-slot-hash.txt
  check_pin bin/gate-sandbox scripts/gate-sandbox-hash.txt
fi

# Newer git versions detach their automatic maintenance after a commit: it writes and removes files
# in .git while a test reads or deletes that folder. Off for every git a test starts, after any
# settings already given this way. These do not reach the receiving side of a local push, or a test
# that sets GIT_CONFIG_COUNT itself: such a test names a global configuration with the settings.
count=${GIT_CONFIG_COUNT:-0}
export "GIT_CONFIG_KEY_$count=maintenance.auto" "GIT_CONFIG_VALUE_$count=false"
count=$((count + 1))
export "GIT_CONFIG_KEY_$count=gc.auto" "GIT_CONFIG_VALUE_$count=0"
export GIT_CONFIG_COUNT=$((count + 1))

# The test files, one per line. Unsharded: the glob's own order, as before. Sharded:
# sorted bytewise, so every shard of one run computes the same list on any locale.
files=$(for t in tests/*.test.sh; do
  if [ ! -e "$t" ]; then
    exit 0
  fi
  printf '%s\n' "$t"
done)
if [ -z "$files" ]; then
  echo "test-bin: no tests/*.test.sh found under $root/tests" >&2
  exit 1
fi
# Newlines separate entries; a blank inside a name would split it into two words.
if printf '%s\n' "$files" | grep -q '[[:blank:]]'; then
  echo "test-bin: a test file name contains whitespace" >&2
  exit 1
fi
# The lists below are expanded unquoted, so a pattern character would name other files.
if printf '%s\n' "$files" | grep -q '[][*?\\]'; then
  echo "test-bin: a test file name contains a shell pattern character" >&2
  exit 1
fi
if [ "$sharded" = 1 ]; then
  files=$(printf '%s\n' "$files" | LC_ALL=C sort)
fi

# --- shard assignment (CI1): balanced by recorded per-file times. The timings
# --- file is data, one `path linux-seconds macos-seconds` row per test file,
# --- with `#` comments and blank lines; FLEET_TEST_BIN_TIMINGS overrides its
# --- path so tests can point the reader at a temp file, and a missing file
# --- means every duration is unknown, never an error. The assignment is the
# --- pure greedy step below: files in descending Linux duration (ties bytewise
# --- ascending), each to the shard with the smallest total so far, ties to the
# --- lowest shard number; an unknown file falls back to 60 seconds.
timings_file=${FLEET_TEST_BIN_TIMINGS:-$root/scripts/test-bin-timings.txt}

# Reads file names on stdin. $1 = shard: print the files of shard $shard_i in input order.
# $1 = longest: print every file, longest first.
plan() {
  awk -v mode="$1" -v timings="$timings_file" -v n="$shard_n" -v i_shard="$shard_i" '
    BEGIN {
      while ((getline line < timings) > 0) {
        sub(/\r$/, "", line)
        if (line ~ /^[ \t]*(#|$)/) continue
        split(line, row, " ")
        if (row[1] != "") linux_sec[row[1]] = row[2] + 0
      }
      close(timings)
    }
    { files[++fc] = $0 }
    function earlier(a, b) {
      if (ldur[a] != ldur[b]) return ldur[a] > ldur[b]
      return files[a] < files[b]
    }
    END {
      for (k = 1; k <= fc; k++) {
        ldur[k] = (files[k] in linux_sec) ? linux_sec[files[k]] : 60
        order[k] = k
      }
      for (k = 1; k <= fc; k++) {
        for (j = k + 1; j <= fc; j++) {
          if (earlier(order[j], order[k])) {
            tmp = order[k]; order[k] = order[j]; order[j] = tmp
          }
        }
      }
      if (mode == "longest") {
        for (k = 1; k <= fc; k++) print files[order[k]]
        exit
      }
      for (k = 1; k <= fc; k++) {
        idx = order[k]
        best = 1
        for (s = 2; s <= n; s++) if (load[s] + 0 < load[best] + 0) best = s
        load[best] += ldur[idx]
        assign[files[idx]] = best
      }
      for (k = 1; k <= fc; k++) if (assign[files[k]] == i_shard) print files[k]
    }
  '
}

selected=""
index=0
if [ "$sharded" = 1 ]; then
  selected=$(printf '%s\n' "$files" | plan shard)
else
  selected=$files
fi
for t in $files; do
  index=$((index + 1))
done
if [ -z "$selected" ]; then
  echo "test-bin: shard $shard_i/$shard_n selects no test file ($index file(s) in total)" >&2
  exit 1
fi

if [ "$list_only" = 1 ]; then
  for t in $selected; do
    printf '%s\n' "$t"
  done
  exit 0
fi

# --- parallel run (FLEET_TEST_BIN_JOBS above 1)

# A worker takes the next unclaimed file until none is left. mkdir is the atomic claim.
worker() {
  for t in "$@"; do
    name=${t##*/}
    mkdir "$work/$name.claim" 2>/dev/null || continue
    began=$(date +%s)
    status=0
    sh "$t" > "$work/$name.out" 2>&1 < /dev/null || status=$?
    printf '%s\n' "$status" > "$work/$name.status"
    echo "test-bin: exit $status after $(($(date +%s) - began)) s: $t"
  done
}

# run_pool <workers> <file>...: returns when every worker has ended. How a worker ended does
# not matter here: only a recorded status counts.
run_pool() {
  width=$1
  shift
  [ "$#" -gt 0 ] || return 0
  while [ "$width" -gt 0 ]; do
    worker "$@" &
    workers="$workers $!"
    width=$((width - 1))
  done
  for pid in $workers; do
    wait "$pid" || :
  done
  workers=''
}

# Prints `pid:pgid` for every live worker of this shell and all their descendants.
family() {
  ps -A -o pid= -o ppid= -o pgid= -o stat= | awk -v self="$$" -v roots="$workers ${!:-}" '
    BEGIN { split(roots, r, " "); for (k in r) root[r[k]] = 1 }
    $4 !~ /^Z/ { parent[$1] = $2; group[$1] = $3 }
    END {
      for (p in parent) if ((p in root) && parent[p] == self) mine[p] = 1
      do {
        grew = 0
        for (p in parent) if (!(p in mine) && (parent[p] in mine)) { mine[p] = 1; grew = 1 }
      } while (grew)
      for (p in mine) print p ":" group[p]
    }
  '
}

# Freezes the workers and their descendants until no new one appears, so none can start a
# process unseen, then ends them: TERM, up to 5 seconds, KILL for what is left. A process id
# is signalled again only while it still has the process group it had when frozen.
stop_family() {
  frozen=' '
  while :; do
    fresh=''
    for entry in $(family); do
      case $frozen in *" $entry "*) continue ;; *) ;; esac
      fresh=1
      kill -STOP "${entry%%:*}" 2>/dev/null || :
      frozen="$frozen$entry "
    done
    [ -n "$fresh" ] || break
  done
  for entry in $frozen; do kill -TERM "${entry%%:*}" 2>/dev/null || :; done
  for entry in $frozen; do kill -CONT "${entry%%:*}" 2>/dev/null || :; done
  tries=0
  while :; do
    left=$(ps -A -o pid= -o pgid= -o stat= | awk -v frozen="$frozen" '
      BEGIN { split(frozen, f, " "); for (k in f) was[f[k]] = 1 }
      $3 !~ /^Z/ && (($1 ":" $2) in was) { print $1 }
    ')
    [ -n "$left" ] || return 0
    [ "$tries" -lt 50 ] || break
    tries=$((tries + 1))
    sleep 0.1 2>/dev/null || sleep 1
  done
  for pid in $left; do kill -KILL "$pid" 2>/dev/null || :; done
}

interrupted() {
  trap '' INT TERM HUP
  echo "test-bin: stopped by a signal; ending the tests still running" >&2
  stop_family
  exit "$1"
}

run_parallel() {
  if ! command -v ps >/dev/null 2>&1; then
    echo "test-bin: FLEET_TEST_BIN_JOBS above 1 needs ps" >&2
    exit 2
  fi
  workers=''
  work=$(mktemp -d "${TMPDIR:-/tmp}/test-bin.XXXXXX") || exit 1
  trap 'rm -rf "$work"' EXIT
  trap 'interrupted 130' INT
  trap 'interrupted 143' TERM
  trap 'interrupted 129' HUP

  together=''
  alone=''
  for t in $(printf '%s\n' "$selected" | plan longest); do
    case $ALONE_TESTS in
      *"
$t "*) alone="$alone $t" ;;
      *) together="$together $t" ;;
    esac
  done
  # Unquoted on purpose: the names hold no blank and no pattern character (checked above).
  run_pool "$jobs" $together
  run_pool 1 $alone

  count=0
  code=0
  failed=''
  for t in $selected; do
    status=$(cat "$work/${t##*/}.status" 2>/dev/null) || status=''
    case $status in
      0)
        count=$((count + 1))
        echo "== $t"
        cat "$work/${t##*/}.out"
        continue
        ;;
      [1-9] | [1-9][0-9] | 1[0-9][0-9] | 2[0-4][0-9] | 25[0-5]) ;;
      *) # not an exit code: no result
        status=1
        rm -f "$work/${t##*/}.status"
        ;;
    esac
    failed="$failed $t"
    [ "$code" -ne 0 ] || code=$status
  done
  for t in $failed; do
    echo "== $t"
    cat "$work/${t##*/}.out" 2>/dev/null || :
    if [ -s "$work/${t##*/}.status" ]; then
      echo "test-bin: FAILED $t (exit $(cat "$work/${t##*/}.status"))"
    else
      echo "test-bin: FAILED $t (no result was recorded)"
    fi
  done
  if [ "$code" -ne 0 ]; then
    echo "test-bin: $count test file(s) passed; failed:$failed" >&2
    exit "$code"
  fi
}

if [ "$jobs" -gt 1 ]; then
  run_parallel
  selected=''
else
  count=0
fi
for t in $selected; do
  echo "== $t"
  status=0
  sh "$t" || status=$?
  if [ "$status" -ne 0 ]; then
    exit "$status"
  fi
  count=$((count + 1))
done

if [ "$sharded" = 1 ]; then
  echo "test-bin: shard $shard_i/$shard_n: $count of $index test file(s) passed"
else
  echo "test-bin: $count test file(s) passed"
fi
