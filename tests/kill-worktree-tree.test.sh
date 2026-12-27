#!/bin/sh
# Tests for bin/kill-worktree-tree: real processes in a temp worktree, the
# script kills only what runs inside it. Skips when /proc is unavailable
# (non-Linux hosts). Run it as `sh`, `dash` or `zsh tests/kill-worktree-tree.test.sh`.
set -u
[ -n "${ZSH_VERSION:-}" ] && emulate sh
here=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT=$here/bin/kill-worktree-tree
if [ ! -r /proc/self/cwd ]; then
  echo 'ok   skipped: no /proc'
  exit 0
fi
T=$(mktemp -d "${TMPDIR:-/tmp}/kill-worktree-tree-test.XXXXXX") || exit 1
T_PHYS=$(cd "$T" && pwd -P) || exit 1
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }

tracked=''
track() { tracked="$tracked $1"; }
alive() { kill -0 "$1" 2>/dev/null; }
# Wait until a pid is gone (reaped), bounded.
wait_gone() {
  i=0
  while alive "$1" && [ "$i" -lt 300 ]; do
    sleep 0.1 2>/dev/null || sleep 1
    i=$((i + 1))
  done
  ! alive "$1"
}
# Every pid whose cwd is inside this test's temp root and whose whole cmdline
# is exactly the given text. A pid with an unreadable or foreign cwd is skipped.
scan_pids() {
  # One find narrows /proc to the cwd links under the temp root (a readlink per
  # pid is far too slow on a busy host); each candidate is then checked exactly.
  for link in $(find /proc -maxdepth 2 -path '/proc/[0-9]*/cwd' -lname "$T_PHYS*" 2>/dev/null); do
    entry=${link%/cwd}
    cwd=$(readlink "$entry/cwd" 2>/dev/null) || continue
    case "$cwd" in
      "$T_PHYS" | "$T_PHYS"/*) ;;
      *) continue ;;
    esac
    [ -r "$entry/cmdline" ] || continue
    if tr '\0' ' ' < "$entry/cmdline" 2>/dev/null | sed 's/ $//' | grep -qxF -- "$1"; then
      printf '%s ' "${entry#/proc/}"
    fi
  done
}
# Wait until no pid matches the given cmdline any more, bounded to 30 s.
wait_scan_gone() {
  i=0
  while [ -n "$(scan_pids "$1")" ] && [ "$i" -lt 300 ]; do
    sleep 0.1 2>/dev/null || sleep 1
    i=$((i + 1))
  done
  [ -z "$(scan_pids "$1")" ]
}
finish() {
  # Tracked pids first, then any sleeper this test may have left (the probe's
  # grandchildren are not tracked), so a failing case never leaves orphans.
  # Only this test's own sleepers inside its own temp root are matched.
  leftovers=''
  for n in 1207 1208 1209 1210 1211 1212 1213 1214; do
    leftovers="$leftovers $(scan_pids "sleep $n")"
  done
  for pid in $tracked $leftovers; do
    [ "$pid" = "$$" ] && continue
    kill -KILL "$pid" 2>/dev/null
  done
  rm -rf "$T"
}
trap finish EXIT
trap 'finish; exit 130' INT TERM

mkdir "$T/wt" "$T/other" "$T/wt/sub" "$T/wt space" "$T/wtx" "$T/wt[1]"

# (a) The owner's probe: `sh -c 'sleep 1207 & sleep 1208'` with its cwd inside
# wt/, plus a sibling sleep that must survive. The cd-ing subshell execs the
# sh so exactly the sh and its two sleeps sit inside wt.
(cd "$T/wt" && exec sh -c 'sleep 1207 & sleep 1208') &
probe=$!
track "$probe"
(cd "$T/other" && exec sleep 1209) &
sibling=$!
track "$sibling"
# A prefix-extended sibling (`<worktree>x`) must survive as well.
(cd "$T/wtx" && exec sleep 1213) &
prefix_sibling=$!
track "$prefix_sibling"
i=0
while [ ! -d "/proc/$probe" ] && [ "$i" -lt 300 ]; do
  sleep 0.1 2>/dev/null || sleep 1
  i=$((i + 1))
done
# Both sleeps must exist before the kill run, or the count is not 3.
i=0
while { [ -z "$(scan_pids 'sleep 1207')" ] || [ -z "$(scan_pids 'sleep 1208')" ]; } && [ "$i" -lt 300 ]; do
  sleep 0.1 2>/dev/null || sleep 1
  i=$((i + 1))
done
out=$(sh "$SCRIPT" "$T/wt" 1)
rc=$?
if [ "$rc" -eq 0 ] && [ "$(printf '%s\n' "$out" | tail -n 1)" = 'killed=3' ]; then
  ok 'the probe run prints killed=3 and exits 0'
else
  bad "the probe run prints killed=3 and exits 0 (rc $rc, out $out)"
fi
wait_gone "$probe" && ok 'the sh is gone' || bad 'the sh is gone'
wait_scan_gone 'sleep 1207' && ok 'sleep 1207 is gone' || bad 'sleep 1207 is gone'
wait_scan_gone 'sleep 1208' && ok 'sleep 1208 is gone' || bad 'sleep 1208 is gone'
alive "$sibling" && ok 'the sibling sleep survives' || bad 'the sibling sleep survives'
kill "$sibling" 2>/dev/null
wait_gone "$sibling" || true
alive "$prefix_sibling" && ok 'the prefix-extended sibling survives' || bad 'the prefix-extended sibling survives'
kill "$prefix_sibling" 2>/dev/null
wait_gone "$prefix_sibling" || true

# (b) A process that ignores TERM is killed after the grace period.
(cd "$T/wt/sub" && exec sh -c 'trap "" TERM; sleep 1210') &
stubborn=$!
track "$stubborn"
i=0
while [ ! -d "/proc/$stubborn" ] && [ "$i" -lt 300 ]; do
  sleep 0.1 2>/dev/null || sleep 1
  i=$((i + 1))
done
out=$(sh "$SCRIPT" "$T/wt" 1)
if [ "$?" -eq 0 ] && wait_gone "$stubborn" && wait_scan_gone 'sleep 1210'; then
  ok 'a TERM-ignoring process is gone after the grace'
else
  bad 'a TERM-ignoring process is gone after the grace'
fi

# (c) A symlink to the worktree still kills: the path is resolved physically.
(cd "$T/wt" && exec sleep 1211) &
sym_sleeper=$!
track "$sym_sleeper"
ln -s "$T/wt" "$T/wt-link"
i=0
while [ ! -d "/proc/$sym_sleeper" ] && [ "$i" -lt 300 ]; do
  sleep 0.1 2>/dev/null || sleep 1
  i=$((i + 1))
done
out=$(sh "$SCRIPT" "$T/wt-link" 1)
if [ "$?" -eq 0 ] && [ "$(printf '%s\n' "$out" | tail -n 1)" = 'killed=1' ] && wait_gone "$sym_sleeper"; then
  ok 'a symlinked worktree path still kills'
else
  bad 'a symlinked worktree path still kills'
fi

# (d) A worktree path containing a space.
(cd "$T/wt space" && exec sleep 1212) &
spaced_sleeper=$!
track "$spaced_sleeper"
i=0
while [ ! -d "/proc/$spaced_sleeper" ] && [ "$i" -lt 300 ]; do
  sleep 0.1 2>/dev/null || sleep 1
  i=$((i + 1))
done
out=$(sh "$SCRIPT" "$T/wt space" 1)
if [ "$?" -eq 0 ] && [ "$(printf '%s\n' "$out" | tail -n 1)" = 'killed=1' ] && wait_gone "$spaced_sleeper"; then
  ok 'a worktree path containing a space kills'
else
  bad 'a worktree path containing a space kills'
fi

# (d2) A worktree path with glob characters, run the way the adapter runs it:
# `sh -c <script text> kill-worktree-tree <wt> <grace>` ($0/$1/$2 binding).
(cd "$T/wt[1]" && exec sleep 1214) &
glob_sleeper=$!
track "$glob_sleeper"
i=0
while [ ! -d "/proc/$glob_sleeper" ] && [ "$i" -lt 300 ]; do
  sleep 0.1 2>/dev/null || sleep 1
  i=$((i + 1))
done
out=$(sh -c "$(cat "$SCRIPT")" kill-worktree-tree "$T/wt[1]" 1)
if [ "$?" -eq 0 ] && [ "$(printf '%s\n' "$out" | tail -n 1)" = 'killed=1' ] && wait_gone "$glob_sleeper"; then
  ok 'a glob-character path through sh -c <text> kills exactly one'
else
  bad 'a glob-character path through sh -c <text> kills exactly one'
fi

# (e) A missing directory prints killed=0 and exits 0.
out=$(sh "$SCRIPT" "$T/missing" 2>/dev/null)
if [ "$?" -eq 0 ] && [ "$out" = 'killed=0' ]; then
  ok 'a missing directory prints killed=0 and exits 0'
else
  bad "a missing directory prints killed=0 and exits 0 ($out)"
fi

# (f) With no worktree argument the script exits 2.
sh "$SCRIPT" >/dev/null 2>&1
[ "$?" -eq 2 ] && ok 'no argument is a usage error' || bad 'no argument is a usage error'

[ "$fails" -eq 0 ] && echo 'kill-worktree-tree: all tests passed' || echo "kill-worktree-tree: $fails failure(s)"
[ "$fails" -eq 0 ]
