#!/bin/sh
# Tests for bin/gate-sandbox. Linux only (skips elsewhere). Two parts:
#   - logic, with a recording stand-in for bubblewrap: needs no sandbox support, runs everywhere;
#   - the real view, with the installed bubblewrap: prints a SKIP line where it cannot start.
# The wrapper has no switch that relaxes its ownership rule. The tests run a COPY in which only the
# seven constants at the top are replaced (configuration path, required owner, folder where the
# ownership walk ends, sandbox program, and for the stand-in the three that set and read the limits),
# so no test needs root and the shipped file stays strict.
# Run it as `sh`, `dash` or `zsh tests/gate-sandbox.test.sh`.
set -u
[ -n "${ZSH_VERSION:-}" ] && emulate sh
here=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT=$here/bin/gate-sandbox
if [ "$(uname -s)" != Linux ] || ! command -v flock >/dev/null 2>&1 || [ ! -x /bin/bash ]; then
  echo 'SKIP gate-sandbox tests: they need Linux, flock and /bin/bash'
  exit 0
fi
umask 022
T=$(mktemp -d "${TMPDIR:-/tmp}/gate-sandbox-test.XXXXXX") || exit 1
T=$(cd "$T" && pwd -P)
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1 (rc ${rc:-none}: $(tr '\n' '~' < "$T/err" 2>/dev/null | cut -c1-300))"; fi; }
finish() { : > "$T/go-on"; chmod -R u+w "$T" 2>/dev/null; rm -rf "$T"; }
trap finish EXIT
wait_for() { # <command>: until it succeeds, at most 120 s
  n=0
  until eval "$1"; do
    [ "$n" -lt 1200 ] || { bad "waited 120 s in vain for: $1"; return 1; }
    n=$((n + 1))
    sleep 0.1 2>/dev/null || sleep 1
  done
}
LINE='gate-slot: no slot within the wait limit'
me=$(id -u)
mkdir -p "$T/etc" "$T/lib" "$T/tools" "$T/trees/one" "$T/trees/two" "$T/trees/bare" "$T/scratch" \
  "$T/clone/.git/worktrees/one" "$T/cache" "$T/pkgs" "$T/locks" "$T/private"
cp "$here/bin/gate-slot" "$T/lib/gate-slot"
printf 'gitdir: %s\n' "$T/clone/.git/worktrees/one" > "$T/trees/one/.git"
cp "$T/trees/one/.git" "$T/trees/two/.git"
echo secret > "$T/private/key"
echo secret > "$T/private/name"
echo cache > "$T/cache/name"
CONF=$T/etc/view.conf

# copy <target> <owner> <sandbox program>: with the stand-in the limits are a stand-in too.
copy() {
  case $3 in
    "$T/lib/stand-in" | "$T/lib/absent") bus=$T/lib/bus of=$T/cgroup-of groups=$T/groups ;;
    *) bus=/usr/bin/busctl of=/proc/self/cgroup groups=/sys/fs/cgroup ;;
  esac
  sed -e "s|^readonly CONFIG=.*|readonly CONFIG=$CONF|" -e "s|^readonly OWNER=.*|readonly OWNER=$2|" \
    -e "s|^readonly TOP=.*|readonly TOP=$T|" -e "s|^readonly BWRAP=.*|readonly BWRAP=$3|" \
    -e "s|^readonly BUSCTL=.*|readonly BUSCTL=$bus|" -e "s|^readonly CGROUP=.*|readonly CGROUP=$of|" \
    -e "s|^readonly CGROUPS=.*|readonly CGROUPS=$groups|" "$SCRIPT" > "$1"
  chmod 755 "$1"
}
conf() { # writes the good configuration, then any extra lines
  {
    echo '# a comment'
    echo "slot $T/lib/gate-slot"
    echo "path $T/tools:/usr/bin:/bin"
    echo "worktrees $T/trees"
    echo "scratch $T/scratch"
    echo 'memory-mib 1024'
    echo 'processes 256'
    for d in /usr /bin /sbin /lib /lib64; do [ ! -e $d ] || echo "ro $d"; done
    echo "ro $T/tools"
    echo "ro $T/clone/.git"
    echo "rw $T/cache"
    echo 'install fake-install --now'
    echo "ro $T/pkgs"
    for l in "$@"; do printf '%s\n' "$l"; done
  } > "$CONF"
}
W=$T/lib/view
# run <command...>: the copy, in the worktree $at; output in $T/out and $T/err, code in $rc
at=$T/trees/one
run() {
  rm -rf "$T"/args.* "$T/calls" "$T/ran" "$T/groups"
  (cd "$at" && FLEET_V2_GATE_LOCK_DIR=$T/locks FLEET_V2_GATE_POLL_SECONDS=1 "$W" "$@") > "$T/out" 2> "$T/err" </dev/null
  rc=$?
}
CHANGED='gate-sandbox: no result, look at the .git folder before the next check'
no_result() { [ "$rc" -eq 75 ] && [ "$(tail -n 1 "$T/err")" = "$CHANGED" ] && ! grep -qF "$LINE" "$T/err"; }
refused() { [ "$rc" -eq 75 ] && [ "$(tail -n 1 "$T/err")" = "$LINE" ] && [ ! -e "$T/ran" ]; }
printf '#!/bin/sh\necho installed\n' > "$T/tools/fake-install"
printf '#!/bin/sh\n: > %s/ran\n' "$T" > "$T/tools/mark"
chmod +x "$T/tools/"*

# --- logic, with the stand-in ---------------------------------------------------------------
cat > "$T/lib/stand-in" <<STAND
#!/bin/sh
n=\$((\$(cat "$T/calls" 2>/dev/null || echo 0) + 1))
echo "\$n" > "$T/calls"
echo "\$\$" > "$T/stand-in.pid"
printf '%s\n' "\$@" > "$T/args.\$n"
if [ "\$(cat "$T/swap-git-at" 2>/dev/null)" = "\$n" ]; then mv .git "$T/git.saved"; ln -s "$T/private/created" .git; fi
[ "\$(cat "$T/fail-at" 2>/dev/null)" != "\$n" ] || { echo 'stand-in: cannot start' >&2; exit 1; }
# bubblewrap closes only what it is told to show. Any other open object would reach the command.
for fd in /proc/\$\$/fd/*; do
  [ -e "\$fd" ] || continue
  case \$(readlink "\$fd") in "$T/lib/stand-in") continue ;; esac
  [ "\${fd##*/}" -le 3 ] || grep -qx "\${fd##*/}" "$T/args.\$n" || readlink "\$fd" >> "$T/leaks"
done
# A host that forbids an empty network: bubblewrap then ends without starting anything.
if [ -e "$T/no-empty-net" ] && grep -qx -e --unshare-net "$T/args.\$n"; then echo 'stand-in: no network namespace' >&2; exit 1; fi
# What a listed folder is in this start, read through the descriptor the wrapper handed over.
fd=\$(grep -x -B1 "$T/cache" "$T/args.\$n" | head -n 1)
[ -z "\$fd" ] || cat "/proc/self/fd/\$fd/name" > "$T/seen.\$n" 2>/dev/null
fd=\$(grep -x -B1 "$T/trees/one" "$T/args.\$n" | head -n 1)
[ -z "\$fd" ] || readlink "/proc/self/fd/\$fd" > "$T/tree.\$n"
fd=\$(grep -x -B1 "$T/trees/own/.git" "$T/args.\$n" | head -n 1)
[ -z "\$fd" ] || readlink "/proc/self/fd/\$fd" > "$T/git.\$n"
if [ -e "$T/hold-trial" ]; then : > "$T/trial-up"; while [ -d "$T" ] && [ -e "$T/hold-trial" ]; do sleep 0.1; done; fi
if [ -e "$T/swap" ]; then rm "$T/swap"; mv "$T/cache" "$T/cache.old"; ln -s private "$T/cache"; mv "$T/trees/one" "$T/trees/moved"; ln -s ../private "$T/trees/one"; fi
while [ "\$1" != -- ]; do shift; done
shift
PATH=$T/tools:/usr/bin:/bin "\$@" 3>&-
rc=\$?
[ -e "$T/silent" ] && [ "\$n" -gt 1 ] || echo "{ \"exit-code\": \$rc }" >&3
exit \$rc
STAND
chmod 755 "$T/lib/stand-in"
# The service manager and the kernel, as far as the limits go: notes the request, then shows it as a
# control group. $T/limits says how it fails: refused, elsewhere, or the file that shows no limit.
cat > "$T/lib/bus" <<BUS
#!/bin/sh
how=\$(cat "$T/limits" 2>/dev/null)
printf '%s\n' "\$@" > "$T/bus-args"
echo "\$PPID" > "$T/bus-parent"
echo call >> "$T/bus-calls"
[ "\$how" != refused ] || { echo 'Failed to connect to bus' >&2; exit 1; }
unit=\$(grep -x 'gate-sandbox-.*\.scope' "$T/bus-args")
value() { grep -x -A2 "\$1" "$T/bus-args" | tail -n 1; }
[ "\$how" = elsewhere ] && echo 0::/app/other.scope > "$T/cgroup-of" || echo "0::/app/\$unit" > "$T/cgroup-of"
g=$T/groups/app/\$unit
mkdir -p "\$g"
value MemoryMax > "\$g/memory.max"; value MemorySwapMax > "\$g/memory.swap.max"; value TasksMax > "\$g/pids.max"
case \$how in *.max) echo max > "\$g/\$how" ;; esac
printf 'low 0\nmax 3\noom 0\noom_kill 0\noom_group_kill 0\n' > "\$g/memory.events"
echo 'max 0' > "\$g/pids.events"
BUS
chmod 755 "$T/lib/bus"
conf
copy "$W" "$me" "$T/lib/stand-in"
check 'the copy under test differs from the shipped file in the seven constants only' \
  '[ "$(diff "$SCRIPT" "$W" | grep -c "^>")" -eq 7 ] && [ "$(diff "$SCRIPT" "$W" | grep "^>" | grep -c "^> readonly [A-Z]*=")" -eq 7 ]'
check 'the shipped file asks for owner 0 up to the root folder' \
  'grep -qx "readonly OWNER=0" "$SCRIPT" && grep -qx "readonly TOP=/" "$SCRIPT"'

run
check 'no command is a usage error' '[ "$rc" -eq 2 ] && [ ! -e "$T/calls" ]'
for code in 0 1 7 75; do
  run sh -c "exit $code"
  check "exit code $code of the command is passed on" '[ "$rc" -eq "$code" ] && ! grep -qF "$LINE" "$T/err"'
done
run printf '%s|' 'a b' "c'd" '' '*'
check 'arguments pass through intact' '[ "$rc" -eq 0 ] && [ "$(cat "$T/out")" = "a b|c'"'"'d||*|" ]'
head_of() { sed '/^--$/q' "$1"; }
check 'the trial start uses the same arguments as the command' \
  '[ "$(cat "$T/calls")" = 2 ] && [ "$(head_of "$T/args.1")" = "$(head_of "$T/args.2")" ]'
check 'the view starts empty, dies with the wrapper and has its own processes and environment' \
  '[ "$(grep -cxE -e "--(die-with-parent|unshare-user|unshare-pid|unshare-ipc|new-session|clearenv)" "$T/args.2")" -eq 6 ] && [ "$(grep -x -B1 / "$T/args.2" | tr "\n" " ")" = "--remount-ro / " ]'
# bubblewrap creates a missing destination and follows a link on the way to it. Inside the worktree
# another process could place such a link, so nothing may be shown there on its own.
check 'nothing is placed inside the worktree, so no link in it can lead out of the view' '! grep -q "^$at/" "$T/args.2"'
check 'the command starts in the worktree, at its own path' \
  '[ "$(grep -x -A1 -e --chdir "$T/args.2" | tail -n 1)" = "$at" ] && [ "$(grep -x -B2 "$at" "$T/args.2" | head -n 1)" = --bind-fd ]'
check 'no open object is handed over that the view does not show' '[ ! -s "$T/leaks" ]'
check 'the temporary folder is gone after the command' '[ -z "$(ls -A "$T/scratch")" ]'

echo 1 > "$T/fail-at"; run mark
check 'a failed trial start runs nothing and gives the slot line and 75' 'refused'
echo 2 > "$T/fail-at"; run mark
check 'a sandbox that fails after a good trial gives 75, not its own code' 'refused'
rm -f "$T/fail-at"
: > "$T/silent"; run true
check 'a sandbox that ends without reporting the code of the command gives 75' '[ "$(cat "$T/calls")" = 2 ] && refused'
rm -f "$T/silent"
copy "$W" "$me" "$T/lib/absent"; run mark
check 'a missing sandbox program never runs the command' 'refused'
copy "$W" "$me" "$T/lib/stand-in"
run no-such-tool
check 'a tool that is not on the configured path gives 75' 'refused'
run ./no-such-tool
check 'a missing program of the worktree itself is a result of the command' '[ "$rc" -eq 127 ]'

# The limits
rm -f "$T/bus-calls"; run mark
check 'the limits are asked for once, for the wrapper itself, without swap, and the command runs' \
  '[ "$rc" -eq 0 ] && [ -e "$T/ran" ] && [ "$(grep -c . "$T/bus-calls")" -eq 1 ] && [ "$(sed "1,/^fail\$/d" "$T/bus-args" | tr "\n" " ")" = "6 PIDs au 1 $(cat "$T/bus-parent") MemoryMax t 1073741824 MemorySwapMax t 0 TasksMax t 256 OOMPolicy s continue CollectMode s inactive-or-failed 0 " ]'
check 'a run below the limits says nothing about them' '[ ! -s "$T/err" ]'
unlimited() { # <how it fails> <title> <words of the reason>
  echo "$1" > "$T/limits"; run mark; rm "$T/limits"; want=$3
  check "$2: 75 and not even a trial start" 'refused && [ ! -e "$T/calls" ] && grep -qF "$want" "$T/err" && [ -z "$(ls -A "$T/scratch")" ]'
}
unlimited refused 'a service manager that refuses the limits' 'did not accept them'
unlimited elsewhere 'a wrapper that is not moved to its scope' 'the scope did not start'
for f in memory.max memory.swap.max pids.max; do
  unlimited $f "a limit that is accepted but not in force ($f)" 'the kernel does not show them'
done
mv "$T/lib/bus" "$T/lib/bus.away"; run mark
check 'a host without the program that sets the limits gives 75' 'refused && [ ! -e "$T/calls" ] && grep -qF "busctl is not installed" "$T/err"'
mv "$T/lib/bus.away" "$T/lib/bus"
printf '#!/bin/sh\nfor g in %s/groups/app/*; do echo "$2" > "$g/$1"; done\nexit "$3"\n' "$T" > "$T/tools/hit"
chmod +x "$T/tools/hit"
for code in 0 1; do
  run hit memory.events 'oom_kill 2' $code
  check "a reached memory limit is one line of the wrapper and the code $code stays" \
    '[ "$rc" -eq "$code" ] && [ "$(cat "$T/err")" = "gate-sandbox: memory limit reached (1024 MiB), processes ended by the kernel: 2" ]'
  run hit pids.events 'max 5' $code
  check "a reached process limit is one line of the wrapper and the code $code stays" \
    '[ "$rc" -eq "$code" ] && [ "$(cat "$T/err")" = "gate-sandbox: process limit reached (256), starts that failed: 5" ]'
done
: > "$T/silent"; run hit memory.events 'oom_kill 1' 1; rm -f "$T/silent"
check 'a view that the memory limit ended gives 75, with the line before the reason' 'refused && head -n 1 "$T/err" | grep -q "memory limit reached"'
run sh -c 'cat /proc/self/oom_score_adj'
check 'the command is ended by the kernel before the wrapper' '[ "$(cat "$T/out")" -gt "$(cat /proc/self/oom_score_adj)" ]'

# A listed folder and the worktree are swapped for links to a private folder by the trial start
# itself: after every check, before the command.
unswap() { rm -f "$T/cache" "$T/trees/one"; mv "$T/cache.old" "$T/cache"; mv "$T/trees/moved" "$T/trees/one"; }
: > "$T/swap"; run true
[ -L "$T/cache" ] && [ -L "$T/trees/one" ] || bad 'the stand-in did not swap the folders'
check 'a folder swapped after its check still gives the checked folder' \
  '[ "$(cat "$T/calls")" = 2 ] && [ "$(cat "$T/seen.1")" = cache ] && [ "$(cat "$T/seen.2")" = cache ]'
check 'a worktree swapped after its check still gives the checked worktree' '[ "$(cat "$T/tree.2")" = "$T/trees/moved" ]'
unswap
run true
check 'no path is handed over by name' '[ "$rc" -eq 0 ] && ! grep -qxE -e "--(ro-|dev-)?bind(-try)?" "$T/args.2"'
mv "$T/cache" "$T/cache.old"; ln -s private "$T/cache"; run mark
check 'a folder that stays swapped refuses every command and names the folder' 'refused && grep -qF "$T/cache is a link" "$T/err"'
rm "$T/cache"; mv "$T/cache.old" "$T/cache"

# The .git file is swapped for a link: by the trial start, then while the command runs.
for n in 1 2; do
  echo $n > "$T/swap-git-at"; run mark
  code=$rc; ran=no; [ ! -e "$T/ran" ] || ran=yes; rm -f "$T/ran"
  check "a .git file swapped for a link in start $n gives 75 and creates nothing outside" \
    'refused && [ "$code" -eq 75 ] && [ ! -e "$T/private/created" ] && [ -L "$at/.git" ]'
  [ $n = 2 ] || check 'a .git file swapped before the command stops it from running' '[ $ran = no ]'
  rm -f "$T/swap-git-at" "$at/.git"; mv "$T/git.saved" "$at/.git"
done
run sh -c 'echo "gitdir: /elsewhere" > .git'
check 'a command that changes the .git file gets no result' 'refused && grep -qF ".git file of the worktree changed" "$T/err"'
cp "$T/trees/two/.git" "$at/.git"
run sh -c 'mv .git same; ln -s same .git'
check 'a link to a file with the same text counts as a change' 'refused && grep -qF ".git file of the worktree changed" "$T/err"'
rm "$at/.git"; mv "$at/same" "$at/.git"

# What the environment of the caller can change in the wrapper
echo 'readonly() { :; }; echo LOADED >&2' > "$T/env.sh"
(cd "$at" && env BASH_ENV="$T/env.sh" 'BASH_FUNC_readonly%%=() { echo LOADED >&2; }' FLEET_V2_GATE_LOCK_DIR="$T/locks" "$W" true) > "$T/out" 2> "$T/err" </dev/null
rc=$?
check 'a start file and a function in the environment are ignored' '[ "$rc" -eq 0 ] && ! grep -q LOADED "$T/err"'

# Setup errors of the slot program: the command never started, so no code of its own
for v in 'FLEET_V2_GATE_SLOTS=0' 'FLEET_V2_GATE_POLL_SECONDS=x' 'FLEET_V2_GATE_WAIT_MAX_SECONDS=07' "FLEET_V2_GATE_LOCK_DIR=$T/none"; do
  rm -f "$T/ran"
  (cd "$at" && env FLEET_V2_GATE_LOCK_DIR="$T/locks" "$v" "$W" mark) > "$T/out" 2> "$T/err" </dev/null
  rc=$?
  check "a slot program that would refuse ${v%%=*} gives 75" 'refused'
done

# The slot
printf '#!/bin/sh\nls -l /proc/self/fd\nflock -n %s/locks/fleet-v2-gate-slot.1 true && echo FREE || echo HELD\n' "$T" > "$T/tools/slot-state"
chmod +x "$T/tools/slot-state"
run slot-state
check 'the wrapper holds the slot while the command runs, and the command does not inherit it' \
  '[ "$(tail -n 1 "$T/out")" = HELD ] && ! grep -q "gate-slot" "$T/out"'
flock "$T/locks/fleet-v2-gate-slot.1" sh -c ': > "$1/held"; while [ -d "$1" ] && [ ! -e "$1/release" ]; do sleep 0.1; done' x "$T" &
holder=$!
wait_for '[ -e "$T/held" ]'
FLEET_V2_GATE_SLOTS=1 FLEET_V2_GATE_WAIT_MAX_SECONDS=1; export FLEET_V2_GATE_SLOTS FLEET_V2_GATE_WAIT_MAX_SECONDS
run mark
unset FLEET_V2_GATE_SLOTS FLEET_V2_GATE_WAIT_MAX_SECONDS
check 'a full host starts no sandbox at all' '[ ! -e "$T/calls" ] && refused'
: > "$T/release"; wait "$holder"

# Who owns the configuration
if [ "$me" -eq 0 ]; then
  echo 'SKIP gate-sandbox: the test with the configuration of an ordinary user, this is root'
else
  copy "$W" 0 "$T/lib/stand-in"; run mark
  check 'a configuration of an ordinary user is refused under the shipped owner rule' 'refused && grep -q "view.conf" "$T/err"'
  copy "$W" "$me" "$T/lib/stand-in"
fi
for m in 664 646; do
  chmod $m "$CONF"; run mark; check "a configuration with mode $m is refused" 'refused'
done
chmod 644 "$CONF"
chmod 775 "$T/etc"; run mark; check 'a configuration in a folder others can write is refused' 'refused'; chmod 755 "$T/etc"
mv "$CONF" "$CONF.real"; ln -s "$CONF.real" "$CONF"; run mark; check 'a linked configuration is refused' 'refused'
rm "$CONF"; run mark; check 'a missing configuration is refused' 'refused'
conf
chmod 775 "$T/lib/gate-slot"; run mark; check 'a slot program others can write is refused' 'refused'; chmod 755 "$T/lib/gate-slot"

owner_rule() { # <owner>: the shipped check of one file, for the slot program
  /bin/bash -c 'eval "$(sed -n "/^trusted()/,/^}/p" "$1")"; OWNER=$2 TOP=$3; trusted "$4"' x "$SCRIPT" "$1" "$T" "$T/lib/gate-slot"
}
check 'a slot program of another owner is refused by the same check' 'owner_rule "$me" && ! owner_rule "$((me + 1))"'

# What the configuration may say
bad_line() { # <title> <line> <words of the reason>
  conf "$2"; run mark; want=$3
  check "refused: $1" 'refused && grep -qF -- "$want" "$T/err" && [ ! -e "$T/calls" ]'
}
real_home=$(getent passwd "$me" | cut -d: -f6)
bad_line 'an unknown word' 'network no' 'unknown line'
bad_line 'a relative folder' 'ro usr' 'not a plain absolute path'
bad_line 'a folder with ..' 'ro /usr/../etc' 'not a plain absolute path'
bad_line 'the root folder' 'ro /' 'not a plain absolute path'
bad_line 'the home folder' "ro $real_home" 'holds the home folder'
bad_line 'all worktrees' "ro $T/trees" 'overlaps the worktrees'
bad_line 'a sibling worktree' "ro $T/trees/two" 'overlaps the worktrees'
bad_line 'a folder above the worktrees' "ro $T" 'overlaps the worktrees'
bad_line 'the folder of the temporary folders' "ro $T/scratch" 'the scratch folder'
bad_line 'a folder that does not exist' "ro $T/none" 'does not exist'
bad_line 'the shared temporary folder' 'ro /tmp' 'must stay absent'
# /var/lib/dpkg/status is a plain file on a Debian host: no file there is an exception.
for p in /dev /sys /proc /sys/fs/cgroup /run /var /snap /var/lib/dpkg/status /run/docker.sock /var/run/docker.sock /var/snap/lxd/common/lxd/unix.socket "/run/user/$me/bus" /run/systemd/private; do
  bad_line "$p" "ro $p" 'must stay absent'
done
bad_line 'a writable folder for the install' "install-rw $T/pkgs" 'unknown line'
for v in '' 0 255 65537 08192 8G 1e4 -1 '1024 2' 99999999999999999999; do
  bad_line "the memory limit '$v'" "memory-mib $v" 'needs a line memory-mib'
done
for v in '' 0 63 16385 0100 max; do
  bad_line "the process limit '$v'" "processes $v" 'needs a line processes'
done
for w in memory-mib processes; do
  conf; grep -v "^$w " "$CONF" > "$T/c"; cat "$T/c" > "$CONF"; run mark
  check "refused: a configuration without the line $w" 'refused && grep -qF "needs a line $w" "$T/err" && [ ! -e "$T/calls" ]'
done
bad_line 'a path below a writable one' "ro $T/cache/name" 'lies below the listed'
bad_line 'a writable path below a read-only one' "rw $T/tools/mark" 'lies below the listed'
for l in 'env YARN_ENABLE_NETWORK' 'set YARN_ENABLE_NETWORK 1' 'set yarn_enable__network 1'; do
  bad_line "the line $l" "$l" 'the wrapper alone sets this'
done
bad_line 'an empty part in the path' 'path /usr/bin::/bin' 'path'
ln -s "$T/private" "$T/alias"
bad_line 'a folder reached through a link' "ro $T/alias/key" 'through a link'
bad_line 'a writable link' "rw $T/alias" 'link'
conf; grep -v '^scratch' "$CONF" > "$T/c"; cat "$T/c" > "$CONF"; run mark
check 'refused: a configuration without a needed line' 'refused && grep -qF "needs the lines" "$T/err"'
conf

# Where the command may start
# Each of the first three has a .git file of its own, so only its place refuses it.
mkdir "$T/trees/one/sub"
for d in "$T" "$T/trees" "$T/trees/one/sub"; do cp "$T/trees/one/.git" "$d/.git"; done
for d in "$T" "$T/trees" "$T/trees/one/sub" "$T/trees/bare"; do
  at=$d; run mark; check "a start in ${d#"$T"}/ is refused" 'refused && grep -qF "not a linked worktree" "$T/err"'
done
ln -s "$T/private/key" "$T/trees/bare/.git"; at=$T/trees/bare; run mark
check 'a worktree whose .git is a link is refused' 'refused && grep -qF "not a linked worktree" "$T/err"'
at=$T/trees/one

# The package folder
run fake-install --now
check 'the package folder is read-only for the install command too' '[ "$rc" -eq 0 ] && [ "$(grep -x -B2 "$T/pkgs" "$T/args.2" | head -n 1)" = --ro-bind-fd ]'

# The network
own_net() { # <start>: that start asked for a network of its own, once, and for nobody else's
  [ "$(head_of "$T/args.$1" | grep -cx -e --unshare-net)" -eq 1 ] && ! head_of "$T/args.$1" | grep -qxE -e '--(share-net|unshare-all)'
}
run true
check 'a command gets an empty network of its own, in the trial start and in the real one' '[ "$rc" -eq 0 ] && own_net 1 && own_net 2'
yarn_offline() { # <start>: that start sets the variable of Yarn once, to 0
  [ "$(head_of "$T/args.$1" | grep -x -A1 YARN_ENABLE_NETWORK | tr '\n' ' ')" = 'YARN_ENABLE_NETWORK 0 ' ] &&
    [ "$(head_of "$T/args.$1" | grep -x -A1 YARN_ENABLE_TELEMETRY | tail -n 1)" = 0 ]
}
YARN_ENABLE_NETWORK=1; export YARN_ENABLE_NETWORK
run fake-install --now
unset YARN_ENABLE_NETWORK
check 'the install command gets an empty network too, in the trial start and in the real one' \
  '[ "$rc" -eq 0 ] && [ "$(cat "$T/out")" = installed ] && [ "$(cat "$T/calls")" = 2 ] && own_net 1 && own_net 2'
check 'the install command runs with the network and the usage counts of Yarn off, whatever the caller sets' 'yarn_offline 1 && yarn_offline 2'
# A command that only looks like the install command. It starts and is an ordinary command (code 0),
# or no tool has that name, so the trial start ends it (code 75).
lookalike() { # <code> <title> <command...>
  want=$1; title=$2; shift 2; run "$@"
  if [ "$want" -eq 0 ]; then
    check "an ordinary command: $title" '[ "$rc" -eq 0 ] && [ "$(cat "$T/out")" = installed ] && own_net 1 && own_net 2 && ordinary 1 && ordinary 2'
  else
    check "not started: $title" 'refused && [ "$(cat "$T/calls")" = 1 ] && own_net 1 && ordinary 1'
  fi
}
ordinary() { ! head_of "$T/args.$1" | grep -qx "YARN_ENABLE_.*"; } # <start>
lookalike 0 'the install command with one more word' fake-install --now --else
lookalike 0 'the install command with one more, empty word' fake-install --now ''
lookalike 0 'the first word of the install command' fake-install
lookalike 75 'the install command as one word' 'fake-install --now'
lookalike 0 'the install command with a space in a word' fake-install '--now '
lookalike 0 'the install command by its path' "$T/tools/fake-install" --now
lookalike 0 'the install command inside another command' sh -c 'fake-install --now'
lookalike 0 'the install command behind another command' env fake-install --now
lookalike 75 'an option of the sandbox program as the command' --share-net fake-install --now
conf 'install fake-install --now a*b'
lookalike 0 'a command that matches the install line only as a pattern' fake-install --now aXb
grep -v '^install ' "$CONF" > "$T/c"; cat "$T/c" > "$CONF"
lookalike 0 'the install words when no install command is configured' fake-install --now
conf
for v in installing=yes install=true net= network=yes view= FLEET_V2_GATE_NETWORK=1; do
  rm -f "$T"/args.* "$T/calls"
  (cd "$at" && env FLEET_V2_GATE_LOCK_DIR="$T/locks" "$v" "$W" true) > "$T/out" 2> "$T/err" </dev/null
  rc=$?
  check "the variable $v of the caller changes nothing" '[ "$rc" -eq 0 ] && own_net 1 && own_net 2 && ordinary 1 && ordinary 2'
done
: > "$T/no-empty-net"; run mark
check 'a host without an empty network gives 75 and never a start with the open one' '[ "$(cat "$T/calls")" = 1 ] && own_net 1 && refused'
run fake-install --now
check 'the same for the install command' '[ "$(cat "$T/calls")" = 1 ] && own_net 1 && refused && [ ! -s "$T/out" ]'
rm "$T/no-empty-net"

# Links that are shown as links
ln -s cache "$T/plain-link"; conf "ro $T/plain-link"; run true
check 'a listed link is shown with its own target' '[ "$rc" -eq 0 ] && [ "$(grep -x -A2 -e --symlink "$T/args.2" | grep -x -B1 "$T/plain-link" | head -n 1)" = cache ]'
ln -s "$T" "$T/way"; conf "ro $T/way/plain-link"; run mark
check 'refused: a link reached through a link' 'refused && grep -qF "through a link" "$T/err"'
rm "$T/way" "$T/plain-link"; conf
# link_read <folder|parent>: the shipped add_mount on one link. After the check, at the moment its
# target is read, the link becomes a folder, or the folder it is in is replaced by another one.
link_read() {
  rm -rf "$T/links" "$T/links.old"; mkdir "$T/links"; ln -s checked "$T/links/link"
  /bin/bash -c '
    eval "$(sed -n "/^within()/p; /^refuse()/,/^}/p; /^plain_path()/,/^}/p; /^pin()/,/^}/p; /^add_mount()/,/^}/p" "$1")"
    readlink() {
      case "$how $*" in
        folder*/link) rm "$dir/link"; mkdir "$dir/link" ;;
        parent*/link) mv "$dir" "$dir.old"; mkdir "$dir"; ln -s swapped "$dir/link" ;;
      esac
      command readlink "$@"
    }
    how=$2 dir=$3 home=/nohome scratch=/noscratch trees=() shown=() mounts=() pins=()
    add_mount ro "$dir/link"
    declare -p mounts' x "$SCRIPT" "$1" "$T/links" > "$T/out" 2> "$T/err"
  rc=$?
}
link_read parent
check 'a link whose folder is replaced after the check keeps the checked target' '[ "$rc" -eq 0 ] && [ -e "$T/links.old" ] && grep -qF "\"--symlink\" [1]=\"checked\"" "$T/out"'
link_read folder
check 'a link that became a folder after the check is refused' '[ "$rc" -eq 75 ] && [ -d "$T/links/link" ] && grep -qF "changed while it was read" "$T/err"'
rm -rf "$T/links" "$T/links.old"

# What a killed wrapper leaves behind
mkdir "$T/scratch/gate-sandbox.old" "$T/scratch/gate-sandbox.busy"
: > "$T/scratch/gate-sandbox.old/lock"; : > "$T/scratch/gate-sandbox.busy/lock"
touch -d '2 hours ago' "$T/scratch/gate-sandbox.old" "$T/scratch/gate-sandbox.busy"
exec 8> "$T/scratch/gate-sandbox.busy/lock"; flock -n 8
touch -d '2 hours ago' "$T/scratch/gate-sandbox.busy"
run true
exec 8>&-
check 'an abandoned temporary folder is removed, one in use is kept' \
  '[ ! -e "$T/scratch/gate-sandbox.old" ] && [ -e "$T/scratch/gate-sandbox.busy" ]'
rm -rf "$T/scratch/gate-sandbox.busy"

# A stop during the trial start: the command never ran.
: > "$T/hold-trial"; rm -f "$T/ran" "$T/calls"
(cd "$at" && FLEET_V2_GATE_LOCK_DIR=$T/locks exec "$W" mark) > "$T/out" 2> "$T/err" </dev/null &
pid=$!
wait_for '[ -e "$T/trial-up" ]'
if tr '\0' ' ' < "/proc/$pid/cmdline" | grep -qF "$T/lib/view"; then kill -s TERM "$pid"; else bad 'the recorded process is not the wrapper'; fi
rm "$T/hold-trial"
wait "$pid"
rc=$?
check 'TERM before the command started gives 75 and runs nothing' 'refused && [ "$(cat "$T/calls")" = 1 ]'

# The only pid signalled is the one started here, and only while its command line names this test.
cat > "$T/tools/wait-here" <<HERE
#!/bin/sh
: > "$T/up"
while [ -d "$T" ] && [ ! -e "$T/go-on" ]; do sleep 0.1; done
HERE
chmod +x "$T/tools/wait-here"
(cd "$at" && FLEET_V2_GATE_LOCK_DIR=$T/locks exec "$W" wait-here) > "$T/out" 2> "$T/err" </dev/null &
pid=$!
wait_for '[ -e "$T/up" ]'
if tr '\0' ' ' < "/proc/$pid/cmdline" | grep -qF "$T/lib/view"; then kill -s TERM "$pid"; else bad 'the recorded process is not the wrapper'; fi
wait "$pid"
rc=$?
check 'TERM to the wrapper gives 143, ends the sandbox program and leaves no temporary folder' \
  '[ "$rc" -eq 143 ] && [ ! -e "/proc/$(cat "$T/stand-in.pid")" ] && [ -z "$(ls -A "$T/scratch")" ]'
: > "$T/go-on"

conf 'env GATE_SANDBOX_TEST_MARK' 'env GATE_SANDBOX_TEST_NONE' 'set ANSWER 4 2'
GATE_SANDBOX_TEST_MARK=kept; export GATE_SANDBOX_TEST_MARK
run true
unset GATE_SANDBOX_TEST_MARK
check 'a listed variable is passed on, an unset one is not, and a set one is set' \
  '[ "$(grep -x -A1 GATE_SANDBOX_TEST_MARK "$T/args.2" | tail -n 1)" = kept ] && [ "$(grep -x -A1 ANSWER "$T/args.2" | tail -n 1)" = "4 2" ] && ! grep -q TEST_NONE "$T/args.2"'
conf

# --- a worktree with a repository of its own, with real git ----------------------------------
# It borrows the objects of the clone $T/source. $T/other is a second clone.
own_repo() { # <folder> <clone>
  git init -q "$1" && printf '%s\n' "$2/.git/objects" > "$1/.git/objects/info/alternates" &&
    git -C "$1" update-ref refs/heads/lane "$(git -C "$2" rev-parse HEAD)" &&
    git -C "$1" symbolic-ref HEAD refs/heads/lane && git -C "$1" reset -q --hard
}
own=$T/trees/own
new_own() { # what a test left at the place is moved aside; the clean-up at the end removes it
  aside=$((${aside:-0} + 1))
  mkdir -p "$T/aside"
  [ ! -e "$own" ] || mv "$own" "$T/aside/$aside"
  own_repo "$own" "$T/source"
}
own_conf() { conf "ro $T/source/.git" "objects $T/source/.git/objects" "$@"; }
have_git=no
if command -v git >/dev/null 2>&1; then have_git=yes; else echo 'SKIP gate-sandbox: the tests of a worktree with its own repository, git is missing'; fi
if [ "$have_git" = yes ]; then
  for c in source other; do
    git init -q "$T/$c"; echo "$c" > "$T/$c/file"; git -C "$T/$c" add file
    git -C "$T/$c" -c user.name=t -c user.email=t@example.invalid commit -q -m "first of $c"
  done
  # A linked worktree: the new line of the configuration must not change anything for it.
  conf "ro $T/source/.git"; run mark; [ "$rc" -eq 0 ] || bad 'the linked worktree did not run'
  cp "$T/args.1" "$T/before.1"; cp "$T/args.2" "$T/before.2"; own_conf; run mark
  check 'the line objects changes nothing in the view of a linked worktree' \
    '[ "$rc" -eq 0 ] && [ ! -s "$T/err" ] && cmp "$T/before.1" "$T/args.1" && cmp "$T/before.2" "$T/args.2"'
  new_own; at=$own
  shown_as() { head_of "$T/args.2" | grep -x -B2 -e "$1" | head -n 1; } # <path>: the option that shows it
  run mark
  check 'a worktree with its own repository runs' '[ "$rc" -eq 0 ] && [ -e "$T/ran" ] && [ ! -s "$T/err" ]'
  check 'the objects of the clone are shown read-only, and nothing else of its .git folder' \
    '[ "$(shown_as "$T/source/.git/objects")" = --ro-bind-fd ] && [ "$(head_of "$T/args.2" | grep -c "^$T/source")" -eq 1 ]'
  check 'its .git folder is shown read-only, after the worktree' \
    '[ "$(shown_as "$own/.git")" = --ro-bind-fd ] && [ "$(shown_as "$own")" = --bind-fd ] && [ "$(head_of "$T/args.2" | grep -x -e "$own" -e "$own/.git" | head -n 2 | tr "\n" " ")" = "$own $own/.git " ]'
  check 'no open object is handed over for it that the view does not show' '[ ! -s "$T/leaks" ]'
  check 'its opened .git folder is handed over in both starts' '[ "$(cat "$T/git.1" "$T/git.2")" = "$own/.git
$own/.git" ]'
  own_conf "rw $T/source/.git/refs"; run mark
  check 'a writable line inside the .git folder of the clone is left out too' '[ "$rc" -eq 0 ] && [ "$(head_of "$T/args.2" | grep -c "^$T/source")" -eq 1 ]'
  own_conf
  not_own() { # <title> <words of the reason>: the worktree as it is now is refused before any start
    run mark; want=$2
    check "own repository, refused: $1" 'refused && [ ! -e "$T/calls" ] && [ "$(tail -n 2 "$T/err" | head -n 1 | grep -cF -- "gate-sandbox: $want")" -eq 1 ]'
    new_own
  }
  list=$own/.git/objects/info/alternates
  mv "$list" "$T/list.away"; not_own 'no borrowed objects' 'the .git folder of the worktree borrows no objects'
  : > "$list"; not_own 'an empty list of borrowed objects' 'the .git folder of the worktree does not borrow from exactly one folder'
  echo "$T/other/.git/objects" >> "$list"; not_own 'two borrowed folders' 'the .git folder of the worktree does not borrow from exactly one folder'
  echo >> "$list"; not_own 'a second, empty line' 'the .git folder of the worktree does not borrow from exactly one folder'
  printf '%s' "$T/source/.git/objects" > "$list"; not_own 'a line without an end' 'the .git folder of the worktree does not borrow from exactly one folder'
  echo "$T/other/.git/objects" > "$list"; not_own 'the objects of another clone' 'the .git folder of the worktree borrows from another folder'
  echo "$T/source/.git/objects/" > "$list"; not_own 'another spelling of the folder' 'the .git folder of the worktree borrows from another folder'
  echo ../../../../source/.git/objects > "$list"; not_own 'a relative folder' 'the .git folder of the worktree borrows from another folder'
  cp "$list" "$T/list"; ln -sf "$T/list" "$list"; not_own 'a linked list' 'the .git folder of the worktree holds something other than files and folders'
  mv "$own/.git/objects" "$T/objects.moved"; ln -s "$T/objects.moved" "$own/.git/objects"; not_own 'a linked objects folder' 'the .git folder of the worktree holds something other than files and folders'
  mkfifo "$own/.git/pipe"; not_own 'a pipe' 'the .git folder of the worktree holds something other than files and folders'
  mv "$own/.git" "$T/moved.git"; ln -s "$T/moved.git" "$own/.git"; not_own 'a link to a .git folder' 'the current folder is not a linked worktree'
  for f in commondir gitdir modules worktrees; do
    echo ../other > "$own/.git/$f"; not_own "a $f entry" "the .git folder of the worktree is not a repository of its own: $f"
  done
  git -C "$own" config core.worktree "$T/other"; not_own 'a repository for another folder' 'the .git folder of the worktree is not a repository of its own: core.worktree'
  echo '[core] worktree = /elsewhere' >> "$own/.git/config"; not_own 'the same in one line' 'the .git folder of the worktree is not a repository of its own: core.worktree'
  for f in HEAD config objects refs; do
    mv "$own/.git/$f" "$T/away.$f"; not_own "no $f" "the .git folder of the worktree is not a repository of its own: no $f"
  done
  if [ "$me" -ne 0 ]; then
    chmod 0 "$own/.git/config"; not_own 'a file that cannot be read' 'the .git folder of the worktree is not readable'
  fi
  truncate -s 2G "$own/.git/big"; not_own 'a very large .git folder' 'the .git folder of the worktree is too large'
  conf "ro $T/source/.git"; not_own 'a configuration without the line objects' "$CONF needs a line objects"
  conf 'objects /srv/../objects'; not_own 'objects with ..' 'objects: not a plain absolute path'
  conf "objects $T/source/.git"; not_own 'a line objects that names another folder' 'objects: not the objects folder'
  conf "objects $T/none/objects"; echo "$T/none/objects" > "$list"; not_own 'a missing objects folder' "$T/none/objects does not exist"
  ln -s "$T/source" "$T/alias-clone"; conf "objects $T/alias-clone/.git/objects"; echo "$T/alias-clone/.git/objects" > "$list"
  not_own 'an objects folder reached through a link' "$T/alias-clone/.git/objects is reached through a link"
  conf "ro $T/source" "objects $T/source/.git/objects"; not_own 'a listed folder that shows the whole clone' "$T/source/.git/objects lies below the listed"
  own_conf "objects $T/other/.git/objects"; not_own 'two lines objects' "$CONF has more than one line objects"
  own_conf
  own_owner() { # <owner>: the shipped check of the .git folder, for a user with that number
    /bin/bash -c 'set -o pipefail; eval "$(sed -n "/^own_state()/,/^}/p" "$1")"
      patience=0; exec {tree_fd}<"$4" {git_fd}<"$4/.git"; own_state "$2" || echo "$why"' x "$SCRIPT" "$1" '' "$own"
  }
  check 'a .git folder of another owner is refused by the same check' \
    '[ -z "$(own_owner "$me")" ] && [ "$(own_owner "$((me + 1))")" = "holds something of another user" ]'

  # The commands of the runbook, as they stand there.
  RUNBOOK=$here/docs/runbooks/gate-sandbox.md
  step_objects() { # step 3c, with this copy and this configuration
    sed -n '/^OWN=/,/^```$/p' "$RUNBOOK" | sed '$d' > "$T/step"
    (TREE=$T/trees/one CLONE=$T/source BIN=$W FLEET_V2_GATE_LOCK_DIR=$T/locks; export FLEET_V2_GATE_LOCK_DIR; . "$T/step") > "$T/out" 2> "$T/err" </dev/null
    said=$(tr '\n' ' ' < "$T/out")
  }
  commit=$(git -C "$T/source" rev-parse HEAD)
  step_objects
  check 'the step of the runbook proves the line objects and leaves no folder' '[ "$said" = "$commit $commit code 0 " ] && [ ! -e "$T/trees/gate-sandbox-objects" ]'
  conf "objects $T/other/.git/objects"; step_objects; own_conf
  check 'the step of the runbook fails for the objects of another clone and leaves no folder' \
    '[ "$said" = "$commit code 75 " ] && grep -qF "borrows from another folder" "$T/err" && [ ! -e "$T/trees/gate-sandbox-objects" ]'
  step_copies() { # step 2a
    sed -n 's/^| 2a | `\([^`]*\)`.*/\1/p' "$RUNBOOK" > "$T/step"
    (BIN=$T/copies/bin CONF=$T/copies/conf; sudo() { "$@"; }; . "$T/step") > "$T/out" 2> "$T/err"
  }
  mkdir "$T/copies"; echo old > "$T/copies/bin"; echo old > "$T/copies/conf"; step_copies
  check 'the step of the runbook keeps a copy of both files' '[ ! -s "$T/out" ] && cmp "$T/copies/bin" "$T/copies/bin.before" && cmp "$T/copies/conf" "$T/copies/conf.before"'
  for f in bin conf; do
    rm -f "$T/copies"/*.before; echo old > "$T/copies/$f.before"; echo new > "$T/copies/bin"; echo new > "$T/copies/conf"; step_copies
    check "the step of the runbook does not overwrite an earlier copy ($f)" '[ "$(cat "$T/out")" = stop ] && [ "$(cat "$T/copies"/*.before | sort -u)" = old ]'
  done

  # What a command does to the .git folder. The stand-in does not protect it, so the comparison must notice.
  # The last line is another one than that of a busy host, which a caller answers with a repeat.
  changed() { # <title> <shell command>
    run sh -c "$2"
    check "own repository, no result after: $1" 'no_result && grep -qF ".git folder of the worktree changed while the command ran (code 0)" "$T/err"'
    new_own
  }
  changed 'a changed setting' 'git config core.fsmonitor /bin/true'
  changed 'a new hook' 'mkdir -p .git/hooks; echo true > .git/hooks/extra'
  changed 'a new empty folder' 'mkdir .git/extra'
  changed 'another mode' 'chmod 755 .git/config'
  changed 'a staged file' 'echo new > new; git add new'
  changed 'a flag in the index that hides a change' 'git update-index --assume-unchanged file'
  changed 'another branch' 'git symbolic-ref HEAD refs/heads/elsewhere'
  changed 'a new object' 'echo more | git hash-object -w --stdin'
  changed 'another list of borrowed objects' "echo $T/other/.git/objects > .git/objects/info/alternates"
  changed 'a removed file' 'mv .git/HEAD head'
  changed 'a new pipe' 'mkfifo .git/pipe'
  changed 'a new socket' 'python3 -I -c "import socket; socket.socket(socket.AF_UNIX).bind(\".git/s\")"'
  changed 'a file filled beyond the limit' 'truncate -s 2G .git/big'
  changed 'a change through a second name of a file' 'ln .git/config twin; echo "# x" >> twin'
  changed 'a .git folder replaced by a link to the same content' 'mv .git same; ln -s same .git'
  changed 'a .git folder replaced by a copy' 'cp -a .git copy; mv .git same; mv copy .git'
  changed 'a .git folder replaced by a file' 'mv .git same; echo "gitdir: same" > .git'
  run sh -c 'touch -d 2001-01-01 .git/config .git; echo x > file; git --no-optional-locks status --porcelain; exit 7'
  check 'own repository: changed work and new times are no change of the .git folder' '[ "$rc" -eq 7 ] && [ "$(cat "$T/out")" = " M file" ]'
  new_own
  TAR_OPTIONS=--exclude=config; export TAR_OPTIONS
  changed 'a changed setting, with a variable of the caller that would hide it' 'echo "# x" >> .git/config'
  unset TAR_OPTIONS
  for n in 1 2; do
    echo $n > "$T/swap-git-at"; run mark
    ran=no; [ ! -e "$T/ran" ] || ran=yes; rm -f "$T/ran" "$T/swap-git-at"
    check "a .git folder swapped for a link in start $n gives 75 and creates nothing outside" \
      'no_result && [ ! -e "$T/private/created" ] && [ -L "$at/.git" ]'
    [ $n = 2 ] || check 'a .git folder swapped before the command stops it from running' '[ $ran = no ]'
    mv "$T/git.saved" "$T/aside/saved.$n"; new_own
  done

  # A second name of a file. Git makes them itself, for objects only, when somebody clones the worktree.
  echo more > "$own/more"; git -C "$own" add more
  git -C "$own" -c user.name=t -c user.email=t@example.invalid commit -q -m more
  git -C "$own" repack -q -d; echo loose | git -C "$own" hash-object -w --stdin > "$T/loose"
  check 'git gives no file in the .git folder a second name when it commits and packs' '[ -z "$(find "$own/.git" -type f -links +1)" ]'
  git clone -q --local "$own" "$T/copy" 2> "$T/err"
  twins=$(cd "$own/.git" && find . -type f -links +1)
  check 'a clone of the worktree gives loose and packed objects a second name' \
    'echo "$twins" | grep -q "^./objects/../" && echo "$twins" | grep -q "^./objects/pack/" && ! echo "$twins" | grep -qv "^./objects/"'
  run mark; check 'own repository: objects with a second name from a clone are accepted' '[ "$rc" -eq 0 ] && [ -e "$T/ran" ]'
  new_own
  for f in config HEAD index refs/heads/lane info/exclude objects/info/alternates; do
    mkdir -p "$own/.git/info"; [ -e "$own/.git/$f" ] || : > "$own/.git/$f"
    ln "$own/.git/$f" "$own/twin"; not_own "a second name of $f" 'the .git folder of the worktree holds a file that has a second name'
  done
  run sh -c 'ln .git/config twin'
  check 'own repository: a second name made while the command runs gives no result and its own reason' \
    'no_result && grep -qF "changed while the command ran (code 0), it holds a file that has a second name" "$T/err"'
  new_own

  # Settings that lead further than the compared folder. Git itself says that each spelling is that setting.
  setting() { # <name git gives it> <name in the reason> <text for printf>
    printf "$3" >> "$own/.git/config"
    git config -f "$own/.git/config" --name-only --list 2>/dev/null | grep -qix -e "$1" || bad "git does not read $1 in: $3"
    not_own "$1 as $(printf '%s' "$3" | tr '\t' ' ')" "the .git folder of the worktree has a setting that is not accepted: $2"
  }
  setting include.path include '[include]\n\tpath = /elsewhere\n'
  setting include.path include '[InClude]path=/elsewhere\n'
  setting includeif.onbranch:lane.path includeIf '[includeIf "onbranch:lane"]\n\tpath = /elsewhere\n'
  setting 'includeif.a\]"b.path' includeIf '[IncludeIF \t"a]\\"b"] path = /elsewhere\n'
  setting extensions.worktreeconfig extensions.worktreeConfig '[extensions]\n\tworktreeConfig = true\n'
  setting extensions.worktreeconfig extensions.worktreeConfig '[EXTENSIONS]\n\tWORKTREECONFIG\n'
  setting core.hookspath core.hooksPath '[core]\n\thooksPath = /elsewhere\n'
  setting core.hookspath core.hooksPath ' \t [CORE] \t HOOKSpath\t=/elsewhere'
  setting core.fsmonitor core.fsmonitor '[core]\n# [user]\nfsmonitor = /elsewhere\n'
  setting core.fsmonitor core.fsmonitor '[user] [core] fsmonitor = /elsewhere\n'
  setting core.sshcommand core.sshCommand '[core] ; [user]\n sshCommand = "/elsewhere" # x\n'
  setting filter.x.clean filter '[filter "x"]\n\tclean = /elsewhere\n'
  setting filter.x.process filter '[Filter.x]\n\tprocess = /elsewhere\n'
  setting core.x.hookspath core.hooksPath '[core.x]\n\thooksPath = /elsewhere\n' # git has no such setting; it is refused as well
  setting diff.x.command 'diff.<driver>.command' '[diff "x"]\n\tcommand = /elsewhere\n'
  setting diff.x.textconv 'diff.<driver>.textconv' '[Diff "x"] TextConv = /elsewhere\n'
  setting merge.x.driver 'merge.<driver>.driver' '[merge "x"]\n\tdriver = /elsewhere\n'
  setting core.pager core.pager '[core]\n\tpager = /elsewhere\n'
  setting pager.log pager '[pager]\n\tlog = /elsewhere\n'
  setting core.editor core.editor '[core]\n\teditor = /elsewhere\n'
  setting core.attributesfile core.attributesFile '[core]\n\tattributesFile = /elsewhere\n'
  setting core.askpass core.askPass '[core]\n\taskPass = /elsewhere\n'
  setting credential.helper credential.helper '[credential]\n\thelper = /elsewhere\n'
  setting credential.https://example.invalid.helper credential.helper '[credential "https://example.invalid"]\n\thelper = /elsewhere\n'
  setting gpg.program gpg.program '[gpg]\n\tprogram = /elsewhere\n'
  setting gpg.ssh.program gpg.program '[gpg "ssh"]\n\tprogram = /elsewhere\n'
  setting diff.external diff.external '[diff]\n\texternal = /elsewhere\n'
  setting alias.x 'alias that starts a program' '[alias]\n\tx = !/elsewhere\n'
  setting alias.x 'alias that starts a program' '[Alias] x = "" "!/elsewhere"\n'
  git -C "$own" config extensions.worktreeConfig true; : > "$own/.git/config.worktree"
  not_own 'a setting as git writes it' 'the .git folder of the worktree is not a repository of its own: config.worktree'
  : > "$own/.git/config.worktree"; not_own 'a second configuration file' 'the .git folder of the worktree is not a repository of its own: config.worktree'
  printf '[Core] WorkTree\t= /elsewhere\n' >> "$own/.git/config"; not_own 'core.worktree in another spelling' 'the .git folder of the worktree is not a repository of its own: core.worktree'
  unclear() { # <title> <text for printf>
    printf "$2" >> "$own/.git/config"; not_own "$1" 'the .git folder of the worktree has a config that cannot be read with certainty'
  }
  unclear 'a value that goes on in the next line' '[user]\n\tname = a\\\n[core]\n'
  unclear 'a value that goes on after an escaped backslash' '[user]\n\tname = a\\\\\\\n[core]\n'
  unclear 'a header that is not closed' '[core\n'
  unclear 'a header with an unknown sign' '[co_re]\n'
  unclear 'a name with an unknown sign' '[core]\n\thooks_path = x\n'
  unclear 'a carriage return' '[user]\r\n'
  unclear 'a zero byte' '[user]\n\tname = a\000b\n'
  unclear 'a very large configuration' "$(printf '#%070000d' 0)"
  printf 'name = x\n' > "$own/.git/config"; not_own 'a setting without a header' 'the .git folder of the worktree has a config that cannot be read with certainty: line 1'
  printf '\357\273\277[core]\n' > "$own/.git/config"; not_own 'a mark before the first line' 'the .git folder of the worktree has a config that cannot be read with certainty: line 1'

  # What the platform writes when it makes such a worktree, and settings that lead nowhere else.
  git init -q --template= --object-format=sha256 --initial-branch=lane -- "$T/made"
  git -C "$T/made" remote add -- origin https://example.invalid/a/b
  git -C "$T/made" config --local -- user.name 'Zoë "Q" #x; \ [core] hooksPath = é'
  git -C "$T/made" config --local -- user.email t@example.invalid
  cp "$T/made/.git/config" "$own/.git/config"; run mark
  check 'own repository: the configuration of a new one is accepted' '[ "$rc" -eq 0 ] && [ -e "$T/ran" ] && grep -q objectformat "$own/.git/config"'
  printf '# [include]\n; hooksPath = x\n\n[branch "a \\"]b"]\n\tremote = origin\n[alias]\n\tst = status !x\n[diff "x"]\n\tbinary\n[merge "x"]\n\tname = x\n[gpg]\n\tformat = ssh\n[core]\n\tabbrev = 12' >> "$own/.git/config"
  run mark; check 'own repository: other settings and comments are accepted' '[ "$rc" -eq 0 ] && [ -e "$T/ran" ]'
  new_own
  for v in 'a\\' '\\' 'a\\\\'; do
    printf '[user]\n\tname = %s\n[core]\n\thooksPath = /elsewhere\n' "$v" >> "$own/.git/config"
    not_own "a refused setting after the value $v" 'the .git folder of the worktree has a setting that is not accepted: core.hooksPath'
    printf '[user]\n\tname = %s\n' "$v" >> "$own/.git/config"; run mark
    check "own repository: the value $v ends in its own line and is accepted" '[ "$rc" -eq 0 ] && [ -e "$T/ran" ] && git config -f "$own/.git/config" user.name >/dev/null'
    new_own
  done
  # Only the folder objects itself may hold files with a second name.
  tab=$(printf '\t')
  for f in ' objects/x' "${tab}objects/x" 'objects /x' 'x/objects/x'; do
    mkdir -p "$own/.git/${f%/*}"; : > "$own/.git/$f"; ln "$own/.git/$f" "$own/twin"
    not_own "a second name of '$f'" 'the .git folder of the worktree holds a file that has a second name'
  done

  # The digest is kept in no file, so a private folder that takes no new file is no change.
  if [ "$me" -ne 0 ]; then
    run sh -c "chmod 400 $T/scratch/gate-sandbox.*/*; chmod 500 $T/scratch/gate-sandbox.*"
    check 'own repository: a private folder that cannot be written is no change of the .git folder' '[ "$rc" -eq 0 ] && [ ! -s "$T/err" ]'
  fi
  copy_with() { sed "$1" "$W" > "$T/lib/view-waits"; chmod 755 "$T/lib/view-waits"; } # <sed script>: another copy
  copy_with 's|^enter() {|&\n  [ ! -e "$own/status" ] \|\| { exec 3>/dev/full; exec "$BWRAP" "${view[@]}" -- "$@"; }|'
  (cd "$at" && FLEET_V2_GATE_LOCK_DIR=$T/locks "$T/lib/view-waits" true) > "$T/out" 2> "$T/err" </dev/null; rc=$?
  rm -f "$T/ran"; check 'own repository: a full scratch folder gives the slot line' 'refused && grep -qF "ended without a result" "$T/err"'

  # A change is told before a view that failed, because a caller repeats after the latter.
  echo 1 > "$T/swap-git-at"; echo 1 > "$T/fail-at"; run mark; mv "$T/git.saved" "$T/aside/failed.1"; new_own
  check 'own repository: a change and a failed trial start give the line of the change' 'no_result && [ ! -e "$T/ran" ] && grep -qF "changed before the command" "$T/err"'
  echo 2 > "$T/swap-git-at"; echo 2 > "$T/fail-at"; run mark; mv "$T/git.saved" "$T/aside/failed.2"; new_own
  check 'own repository: a change and a view without a result give the line of the change' 'no_result && grep -qF "changed while the command ran (code 1)" "$T/err"'
  rm -f "$T/swap-git-at"
  echo 1 > "$T/fail-at"; run mark
  check 'own repository: a failed trial start alone gives the slot line' 'refused && grep -qF "the trial start failed" "$T/err"'
  echo 2 > "$T/fail-at"; run mark; rm -f "$T/fail-at"
  check 'own repository: a view without a result alone gives the slot line' 'refused && grep -qF "ended without a result" "$T/err"'

  # A stop. The copy of the wrapper waits in the last comparison, so that the test can hit it there.
  signalled() { # <signal> <file that says it is time> <file that holds it> <program> <command>
    rm -f "$2" "$T/ran" "$T/calls"; : > "$3"
    (cd "$at" && FLEET_V2_GATE_LOCK_DIR=$T/locks exec "$4" sh -c "$5") > "$T/out" 2> "$T/err" </dev/null &
    pid=$!
    wait_for "[ -e '$2' ]"
    [ -z "$from_outside" ] || (cd "$at" && sh -c "$from_outside")
    if tr '\0' ' ' < "/proc/$pid/cmdline" | grep -qF "$4"; then kill -s "$1" "$pid"; else bad 'the recorded process is not the wrapper'; fi
    [ "$3" = "$T/hold-command" ] || rm "$3"
    wait "$pid"
    rc=$?
    rm -f "$3"
  }
  from_outside=''
  copy_with "s|^same_git() {|&\n  [ -z \"\$ended\" ] \|\| { : > $T/comparing; while [ -e $T/hold-compare ]; do sleep 0.1; done; }|"
  stopped() { signalled TERM "$T/comparing" "$T/hold-compare" "$T/lib/view-waits" "$1"; }
  stopped true
  check 'TERM during the last comparison says so' \
    'refused && grep -qF "stopped after the command ended, during the last comparison" "$T/err" && ! grep -qF "before the command started" "$T/err"'
  stopped 'echo "# x" >> .git/config'
  check 'TERM during the last comparison of a changed .git folder gives the line of the change' 'no_result && [ -z "$(ls -A "$T/scratch")" ]'
  new_own
  hold=": > $T/command-up; while [ -e $T/hold-command ]; do sleep 0.1; done"
  for sig in TERM:143 HUP:129; do # a background process of this shell ignores INT, so that one cannot be tested
    want=${sig#*:}; sig=${sig%:*}
    signalled $sig "$T/command-up" "$T/hold-command" "$W" "$hold"
    check "own repository: $sig while the command runs gives $want when nothing changed" '[ "$rc" -eq "$want" ] && [ ! -s "$T/err" ] && [ -z "$(ls -A "$T/scratch")" ]'
    signalled $sig "$T/command-up" "$T/hold-command" "$W" "echo '# x' >> .git/config; $hold"
    check "own repository: $sig while the command runs gives the line of a change" \
      'no_result && grep -qF ".git folder of the worktree changed while the command ran" "$T/err" && [ -z "$(ls -A "$T/scratch")" ]'
    new_own
  done
  signalled TERM "$T/trial-up" "$T/hold-trial" "$W" ": > $T/ran"
  check 'own repository: TERM during the trial start gives the slot line when nothing changed' 'refused && [ "$(cat "$T/calls")" = 1 ] && grep -qF "stopped before the command started" "$T/err"'
  from_outside='echo "# x" >> .git/config'
  signalled TERM "$T/trial-up" "$T/hold-trial" "$W" ": > $T/ran"
  check 'own repository: TERM during the trial start gives the line of a change' 'no_result && [ ! -e "$T/ran" ] && grep -qF "changed before the command" "$T/err"'
  new_own
  # Between the two: this copy waits after the trial start and its comparison.
  copy_with "s|^: > \"\$own/status\" .*|&\n: > $T/between; while [ -e $T/hold-between ]; do sleep 0.1; done|"
  signalled TERM "$T/between" "$T/hold-between" "$T/lib/view-waits" ": > $T/ran"
  check 'own repository: TERM between the trial start and the command gives the line of a change' 'no_result && [ ! -e "$T/ran" ] && grep -qF "changed before the command" "$T/err"'
  new_own
  # A reading that does not end: tar waits here, and timeout ends it.
  from_outside=": > $T/slow-tar"
  printf '#!/bin/sh\n[ ! -e "%s/slow-tar" ] || exec sleep 60\nexec /usr/bin/env tar "$@"\n' "$T" > "$T/lib/tar"; chmod +x "$T/lib/tar"
  copy_with "s|\" tar --create|\" $T/lib/tar --create|; s|^  patience=5|  patience=1|"
  signalled TERM "$T/command-up" "$T/hold-command" "$T/lib/view-waits" "$hold"
  check 'own repository: a stop does not wait for a comparison without an end, and does not take it as unchanged' \
    'no_result && grep -qF "could not be compared, it was not read within 1 seconds" "$T/err"'
  from_outside=''; rm "$T/slow-tar"
  new_own
  at=$T/trees/one; conf
fi

# --- the real view --------------------------------------------------------------------------
real=yes
# The view needs the service manager of the user as well, with both controllers in its hands. A
# container, a system service or the view itself has none: that is a host to skip, not a failure.
limits_work() {
  env -i XDG_RUNTIME_DIR="/run/user/$me" /usr/bin/busctl --user --quiet call org.freedesktop.systemd1 \
    /org/freedesktop/systemd1 org.freedesktop.DBus.Peer Ping >/dev/null 2>&1 || return 1
  given=" $(cat "/sys/fs/cgroup/user.slice/user-$me.slice/user@$me.service/cgroup.controllers" 2>/dev/null) "
  case $given in *' memory '*) ;; *) return 1 ;; esac
  case $given in *' pids '*) ;; *) return 1 ;; esac
}
if ! /usr/bin/bwrap --unshare-user --unshare-pid --ro-bind / / true 2>/dev/null; then
  real=no
  echo 'SKIP gate-sandbox: the tests of the real view did not run, bubblewrap is missing or cannot start here'
elif ! limits_work; then
  real=no
  echo 'SKIP gate-sandbox: the tests of the real view did not run, the service manager of the user cannot set limits here'
else
  copy "$W" "$me" /usr/bin/bwrap
  # The same swap, by a small program in front of the real one.
  cat > "$T/lib/swapper" <<SWAP
#!/bin/sh
if [ -e "$T/swap" ]; then rm "$T/swap"; mv "$T/cache" "$T/cache.old"; ln -s private "$T/cache"; mv "$T/trees/one" "$T/trees/moved"; ln -s ../private "$T/trees/one"; fi
exec /usr/bin/bwrap "\$@"
SWAP
  chmod 755 "$T/lib/swapper"; copy "$W" "$me" "$T/lib/swapper"
  : > "$T/swap"; run sh -c 'cat "$1/cache/name"; ls -d sub; cat key name' x "$T"
  [ -L "$T/cache" ] && [ -L "$T/trees/one" ] || bad 'the program did not swap the folders'
  check 'real: folders swapped after their check never reach the view' '[ "$(tr "\n" " " < "$T/out")" = "cache sub " ]'
  unswap; copy "$W" "$me" /usr/bin/bwrap
  # A link in place of .git, aimed at a missing file outside in each way the set-up could resolve it.
  for to in "$T/private/created" "/oldroot$T/private/created" ../../private/created; do
    cat > "$T/lib/swapper" <<SWAP
#!/bin/sh
if [ -e "$T/swap" ]; then rm "$T/swap"; rm "$at/.git"; ln -s "$to" "$at/.git"; fi
exec /usr/bin/bwrap "\$@"
SWAP
    copy "$W" "$me" "$T/lib/swapper"
    : > "$T/swap"; run mark
    check "real: a link in place of .git creates nothing outside (${to%"$T"*})" 'refused && [ -L "$at/.git" ] && [ ! -e "$T/private/created" ]'
    rm -f "$at/.git"; cp "$T/trees/two/.git" "$at/.git"
  done
  copy "$W" "$me" /usr/bin/bwrap
  run sh -c 'exit 7'; check 'real: the exit code is passed on' '[ "$rc" -eq 7 ]'
  run sh -c 'kill -9 $$'; check 'real: a command ended by a signal gives 128 plus the signal' '[ "$rc" -eq 137 ]'
  run cat "$T/private/key"; check 'real: a file that is not listed is absent' '[ "$rc" -ne 0 ] && ! grep -q secret "$T/out"'
  run sh -c 'ls -A "$HOME"; [ -n "$(ls -A "$HOME")" ] || { echo x > "$HOME/new" && echo writable; }'
  check 'real: the home folder is empty and private' '[ "$(cat "$T/out")" = writable ] && [ ! -e "$real_home/new" ]'
  run ls -A "$T/trees"; check 'real: the other worktrees are absent' '[ "$(cat "$T/out")" = one ]'
  for s in /run/docker.sock /var/run/docker.sock /var/snap/lxd/common/lxd/unix.socket /var/lib/lxd/unix.socket "/run/user/$me/bus" "/run/user/$me/systemd/private" /run/systemd/private /run/dbus/system_bus_socket; do
    note=''; [ -e "$s" ] || note=' (not visible outside either)'
    run sh -c '[ ! -e "$1" ] && [ ! -L "$1" ] && echo absent' x "$s"
    check "real: $s is absent$note" '[ "$(cat "$T/out")" = absent ]'
  done
  run sh -c 'for d in /run /var /snap /sys; do [ ! -e $d ] || echo $d; done; find /dev -type b; [ ! -e /dev/kmsg ] || echo kmsg'
  check 'real: /run, /var, /snap, /sys and the devices of the host are absent' '[ "$rc" -eq 0 ] && [ ! -s "$T/out" ]'
  run sh -c 'echo x > "$1/clone/.git/config"' x "$T"
  check 'real: the listed .git folder is readable and not writable' '[ "$rc" -ne 0 ] && [ ! -e "$T/clone/.git/config" ]'
  run sh -c 'rm -f .git; ln -s /elsewhere .git'
  check 'real: a command that replaces the .git file gets no result' 'refused'
  rm -f "$at/.git"; cp "$T/trees/two/.git" "$at/.git"
  run sh -c 'echo a > made; echo b > "$1/cache/made"; echo c > /tmp/made; echo "$TMPDIR"; pwd' x "$T"
  check 'real: the worktree at its own path, the listed folder and /tmp are writable' \
    '[ "$(cat "$at/made" "$T/cache/made" | tr -d "\n")" = ab ] && [ "$(tr "\n" " " < "$T/out")" = "/tmp $at " ] && [ -z "$(ls -A "$T/scratch")" ]'
  run sh -c 'echo x > /new || echo x > /usr/new'; check 'real: the root folder is read-only' '[ "$rc" -ne 0 ]'
  export GATE_SANDBOX_TEST_MARK=leak
  run env; check 'real: the environment of the caller stays outside' '[ "$rc" -eq 0 ] && ! grep -q leak "$T/out"'
  conf 'env GATE_SANDBOX_TEST_MARK' 'set ANSWER 4 2'; run env
  check 'real: a listed variable is passed on and a set one is set' 'grep -qx GATE_SANDBOX_TEST_MARK=leak "$T/out" && grep -qx "ANSWER=4 2" "$T/out"'
  unset GATE_SANDBOX_TEST_MARK; conf
  exec 7< "$T/private/key"
  run sh -c 'ls /proc/self/fd | wc -l; cat <&7'; exec 7<&-
  check 'real: an open file of the caller does not reach the command' '! grep -q secret "$T/out" && [ "$(head -n 1 "$T/out")" -eq 4 ]'
  # The limits, with small ones of this test. Every loop below also ends without a limit.
  small() { conf; sed -i -e "s/^memory-mib .*/memory-mib $1/" -e "s/^processes .*/processes $2/" "$CONF"; }
  small 256 64
  run sh -c 'python3 -I -c "x = bytearray(1 << 30)"; echo "then $?"'
  check 'real: a program that takes too much memory is ended alone, and the wrapper says so' \
    '[ "$rc" -eq 0 ] && [ "$(cat "$T/out")" = "then 137" ] && [ "$(grep -c "^gate-sandbox: memory limit reached (256 MiB)" "$T/err")" -eq 1 ]'
  run sh -c 'head -c 1G /dev/zero > /dev/shm/fill; echo then'
  check 'real: a file in shared memory counts too, and the wrapper outlives it' \
    'grep -q "^gate-sandbox: memory limit reached" "$T/err" && [ -z "$(ls -A "$T/scratch")" ]'
  cat > "$T/tools/fork-loop" <<'FORKS'
#!/usr/bin/python3 -I
import os, signal
started = failed = 0
for _ in range(300):
    try:
        if os.fork() == 0:
            signal.alarm(60)
            signal.pause()
        started += 1
    except BlockingIOError:
        failed += 1
print('stopped' if failed and started < 64 else 'free', started, failed, flush=True)
FORKS
  chmod +x "$T/tools/fork-loop"
  run fork-loop
  check 'real: a fork loop stops at the limit, ends with the command, and the wrapper says so' \
    '[ "$rc" -eq 0 ] && grep -q "^stopped" "$T/out" && grep -q "^gate-sandbox: process limit reached (64)" "$T/err"'
  run true
  check 'real: the next check starts and says nothing about limits' '[ "$rc" -eq 0 ] && [ ! -s "$T/err" ]'
  run unshare -UrmC sh -c 'mkdir /tmp/c && mount -t cgroup2 none /tmp/c && cat /tmp/c/memory.max && { echo max > /tmp/c/memory.max; echo max > /tmp/c/pids.max; cat /tmp/c/memory.max /tmp/c/pids.max; }'
  check 'real: a command that mounts the control groups cannot raise its limits' '[ "$(tr "\n" " " < "$T/out")" = "268435456 268435456 64 " ]'
  conf
  run sh -c 'ls -d /proc/[0-9]* | wc -l'; check 'real: only its own processes are visible' '[ "$(cat "$T/out")" -le 5 ]'

  # Ending the wrapper ends the command. The command writes nothing about its pid that the test
  # would signal: the only pid signalled is the one started here, checked by its command line.
  # The clean-up of a worktree finds processes by working directory, so that is how it looks too.
  inside() { # processes whose working directory, seen from outside, is the worktree
    ls -l /proc/[0-9]*/cwd 2>/dev/null | sed -n "s|^.* \(/proc/[0-9]*\)/cwd -> $at\$|\1|p" | while read -r p; do
      ! tr '\0' ' ' < "$p/cmdline" 2>/dev/null | grep -q '^sleep 987 ' || echo "$p"
    done
  }
  for sig in TERM KILL; do
    rm -f "$at/up"
    (cd "$at" && FLEET_V2_GATE_LOCK_DIR=$T/locks exec "$W" sh -c ': > up; sleep 987; :') > "$T/out" 2> "$T/err" </dev/null &
    pid=$!
    wait_for '[ -e "$at/up" ] && [ -n "$(inside)" ]' && ok "real: the process is found by its working directory ($sig)"
    if tr '\0' ' ' < "/proc/$pid/cmdline" | grep -qF "$T/lib/view"; then kill -s $sig "$pid"; else bad 'the recorded process is not the wrapper'; fi
    wait "$pid"
    rc=$?
    wait_for '[ -z "$(inside)" ]' && ok "real: $sig to the wrapper ends the command"
    [ $sig != TERM ] || check 'real: TERM leaves no temporary folder and gives 143' '[ "$rc" -eq 143 ] && [ -z "$(ls -A "$T/scratch")" ]'
  done
  rm -rf "$T/scratch"/*

  if command -v git >/dev/null 2>&1; then
    rm -rf "$T/clone" "$T/trees/one"
    git init -q "$T/clone"
    git -C "$T/clone" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m first
    git -C "$T/clone" worktree add -q "$T/trees/one" -b one
    run git status --porcelain --branch
    check 'real: git reads a linked worktree through the listed .git folder' '[ "$rc" -eq 0 ] && [ "$(cat "$T/out")" = "## one" ]'

    at=$own; own_conf; new_own
    run sh -c 'git log --format=%s && touch file && git status --porcelain --branch && git diff --exit-code'
    check 'real: git reads an own repository and the borrowed history, and that is no change' '[ "$rc" -eq 0 ] && [ "$(tr "\n" , < "$T/out")" = "first of source,## lane," ]'
    step_objects
    check 'real: the step of the runbook proves the line objects' '[ "$said" = "$commit $commit code 0 " ] && [ ! -e "$T/trees/gate-sandbox-objects" ]'
    run sh -c 'ls -A "$1/source"; ls -A "$1/source/.git"' x "$T"
    check 'real: of the clone only the objects are there' '[ "$(tr "\n" " " < "$T/out")" = ".git objects " ]'
    for f in "$own/.git/config" "$own/.git/new" "$T/source/.git/objects/new"; do
      run sh -c 'echo mark-of-test >> "$1" || exit 9' x "$f"
      check "real: a command cannot write ${f#"$T"}, and its own code stays" '[ "$rc" -eq 9 ] && ! grep -qs mark-of-test "$f"'
    done
    run sh -c 'mv .git moved; git rev-parse HEAD'
    check 'real: a command cannot move the .git folder' '[ "$rc" -eq 0 ] && [ "$(cat "$T/out")" = "$(git -C "$own" rev-parse HEAD)" ]'
    run sh -c 'ln .git/config twin || exit 9'
    check 'real: a command cannot give a file of the .git folder a second name' '[ "$rc" -eq 9 ] && [ ! -e "$own/twin" ]'
    ln "$own/.git/config" "$own/twin"; run mark
    check 'real: a .git folder with a second name of its configuration starts nothing' 'refused && grep -qF "has a second name" "$T/err"'
    rm "$own/twin"
    # Another process changes the folder while the command runs: the test itself, from outside.
    (cd "$at" && FLEET_V2_GATE_LOCK_DIR=$T/locks exec "$W" sh -c ': > up; n=0; until [ -e go ] || [ $n -ge 600 ]; do n=$((n + 1)); sleep 0.1; done') > "$T/out" 2> "$T/err" </dev/null &
    pid=$!
    wait_for '[ -e "$own/up" ]'; echo '# x' >> "$own/.git/config"; : > "$own/go"
    wait "$pid"
    rc=$?
    check 'real: a change from outside while the command runs gives no result and not the slot line' 'no_result && grep -qF "changed while the command ran (code 0)" "$T/err"'
    rm -f "$own/up"
    (cd "$at" && FLEET_V2_GATE_LOCK_DIR=$T/locks exec "$W" sh -c ': > up; sleep 987; :') > "$T/out" 2> "$T/err" </dev/null &
    pid=$!
    wait_for '[ -e "$own/up" ]'; echo '# x' >> "$own/.git/config"
    if tr '\0' ' ' < "/proc/$pid/cmdline" | grep -qF "$T/lib/view"; then kill -s TERM "$pid"; else bad 'the recorded process is not the wrapper'; fi
    wait "$pid"
    rc=$?
    check 'real: TERM after a change from outside gives the line of the change' 'no_result && [ -z "$(ls -A "$T/scratch")" ]'
    n=0
    for to in "$T/private/created" "/oldroot$T/private/created" "$T/private"; do
      new_own; n=$((n + 1)); before=$(ls -A "$T/private")
      printf '#!/bin/sh\nif [ -e "%s/swap" ]; then rm "%s/swap"; mv "%s/.git" "%s/aside/git.%s"; ln -s "%s" "%s/.git"; fi\nexec /usr/bin/bwrap "$@"\n' \
        "$T" "$T" "$own" "$T" "$n" "$to" "$own" > "$T/lib/swapper"
      copy "$W" "$me" "$T/lib/swapper"; : > "$T/swap"; run mark
      check "real: a link in place of the .git folder runs nothing and creates nothing outside ($n)" \
        'no_result && [ ! -e "$T/ran" ] && [ -L "$own/.git" ] && [ "$(ls -A "$T/private")" = "$before" ]'
    done
    copy "$W" "$me" /usr/bin/bwrap; new_own; at=$T/trees/one; conf
  fi
fi

# --- a real install -------------------------------------------------------------------------
# With the Yarn of this repository, a registry of this test on the host's loopback, and a package
# folder of this test. The registry answers all the time, so only the view keeps the install from it.
real_install() {
  yarn=$(sed -n 's/.*"packageManager": "yarn@\([0-9.]*\).*/\1/p' "$here/package.json")
  corepack=${COREPACK_HOME:-$real_home/.cache/node/corepack}
  node=$(command -v node) && node=$(readlink -f "$node") && node=${node%/bin/node}
  if [ -z "$yarn" ] || [ ! -d "$corepack/v1/yarn/$yarn" ] || [ ! -x "$node/bin/yarn" ]; then
    real=part
    echo 'SKIP gate-sandbox: the real install did not run, node or the Yarn of this repository is not here'
    return
  fi
  cat > "$T/tools/registry" <<'REGISTRY'
#!/usr/bin/python3 -I
import http.server, io, json, os, sys, tarfile
port_file, folder = sys.argv[1:]
def pack(name): # both packages have a script that records what it reaches
    data = json.dumps({'name': name, 'version': '1.0.0', 'scripts': {'postinstall': 'fake-install > ran'}}).encode()
    packed = io.BytesIO()
    with tarfile.open(fileobj=packed, mode='w:gz') as t:
        entry = tarfile.TarInfo('package/package.json')
        entry.size = len(data)
        t.addfile(entry, io.BytesIO(data))
    return packed.getvalue()
class Answer(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        name = 'built-package' if self.path.startswith('/built-') else 'example-package'
        url = 'http://127.0.0.1:%d/%s/-/%s-1.0.0.tgz' % (self.server.server_port, name, name)
        about = {'name': name, 'dist-tags': {'latest': '1.0.0'},
                 'versions': {'1.0.0': {'name': name, 'version': '1.0.0', 'dist': {'tarball': url}}}}
        body = pack(name) if self.path.endswith('.tgz') else json.dumps(about).encode()
        self.send_response(200)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
server = http.server.HTTPServer(('127.0.0.1', 0), Answer)
server.timeout = 0.2
with open(port_file + '.new', 'w') as f:
    f.write(str(server.server_port))
os.rename(port_file + '.new', port_file)
while os.path.isdir(folder) and not os.path.exists(folder + '/net-stop'):
    server.handle_request()
REGISTRY
  chmod +x "$T/tools/registry"
  "$T/tools/registry" "$T/registry-port" "$T" > "$T/registry.log" 2>&1 &
  registry=$!
  wait_for '[ -s "$T/registry-port" ]' || return
  # The script of the project runs during the install and records what it reaches, and whether it can
  # write next to the packages. The settings of the project ask for the network.
  printf '#!/bin/sh\nfake-install > reached\ntouch %s/yarn/cache/new 2>/dev/null && echo written > cache-try || echo refused > cache-try\n' "$T" > "$T/tools/after-install"
  chmod +x "$T/tools/after-install"
  printf '{"name":"example","packageManager":"yarn@%s","dependencies":{"built-package":"1.0.0","example-package":"1.0.0"},"dependenciesMeta":{"built-package":{"built":true}},"scripts":{"postinstall":"after-install"}}\n' \
    "$yarn" > "$at/package.json"
  printf 'nodeLinker: node-modules\nenableScripts: false\nenableTelemetry: false\nenableNetwork: true\nunsafeHttpWhitelist: ["127.0.0.1"]\nnpmRegistryServer: "http://127.0.0.1:%s"\n' \
    "$(cat "$T/registry-port")" > "$at/.yarnrc.yml"
  : > "$at/yarn.lock" # makes this folder a project of its own, whatever lies above it
  mkdir "$T/yarn" "$T/checkout"
  set -- 'install yarn install --immutable' "path $T/tools:$node/bin:/usr/bin:/bin" "ro $corepack" "set COREPACK_HOME $corepack" \
    "ro $T/yarn" "set YARN_GLOBAL_FOLDER $T/yarn"
  case $node in /usr | /usr/*) ;; *) set -- "$@" "ro $node" ;; esac
  conf "$@"
  fill() { # <folder> <arguments of the install>: the trusted step, outside the view
    (cd "$1" && shift && PATH=$T/tools:$node/bin:$PATH COREPACK_HOME=$corepack YARN_GLOBAL_FOLDER=$T/yarn yarn install "$@") > "$T/err" 2>&1 </dev/null
    rc=$?
  }
  package() { ls "$T/yarn/cache" | grep -q '^example-package-npm-1.0.0-'; }
  fill "$at" --no-immutable
  check 'real: outside, the install fills the cache and its scripts reach the host' '[ "$rc" -eq 0 ] && package && [ "$(cat "$at/reached" "$at/node_modules/built-package/ran" "$at/cache-try" | tr "\n" ,)" = "$outside,$outside,written," ]'
  rm -rf "$at/node_modules" "$at/reached" "$at/cache-try" "$T/yarn/cache/new"
  cache_state() { find "$T/yarn" -printf '%p %s %T@ %C@\n' | sort; }
  before=$(cache_state)
  run yarn install --immutable
  check 'real: the install succeeds from the read-only cache and changes nothing in it' \
    '[ "$rc" -eq 0 ] && [ -f "$at/node_modules/example-package/package.json" ] && [ "$(cache_state)" = "$before" ]'
  check 'real: a script of the install cannot write to the package cache' '[ "$(cat "$at/cache-try")" = refused ]'
  check 'real: the script of a dependency marked "built: true" runs, in the closed view; one without the mark does not run' \
    '[ "$(cat "$at/node_modules/built-package/ran")" = "$closed" ] && [ ! -e "$at/node_modules/example-package/ran" ]'
  run sh -c ': > "$1/yarn/cache/new"' x "$T"
  check 'real: any other command cannot write to the package cache either' '[ "$rc" -ne 0 ] && [ ! -e "$T/yarn/cache/new" ]'
  check 'real: during it a port and an abstract socket of the host are closed and no route leads out' '[ "$(cat "$at/reached")" = "$closed" ]'
  rm -rf "$at/node_modules" "$T/yarn/cache"/example-package-npm-*
  YARN_ENABLE_NETWORK=1; export YARN_ENABLE_NETWORK
  run yarn install --immutable
  unset YARN_ENABLE_NETWORK
  check "real: a package missing from the cache gives Yarn's own code and names the package" \
    '[ "$rc" -eq 1 ] && ! grep -qF "$LINE" "$T/err" && grep "YN0080.*example-package@npm:1.0.0: Request to .* has been blocked because of your configuration settings" "$T/out" >/dev/null'
  cp "$at/package.json" "$at/yarn.lock" "$at/.yarnrc.yml" "$T/checkout"
  fill "$T/checkout" --immutable --mode=skip-build
  check 'real: the step of the runbook fills the cache and runs no script' '[ "$rc" -eq 0 ] && package && [ ! -e "$T/checkout/reached" ] && [ ! -e "$T/checkout/node_modules/built-package/ran" ]'
  run yarn install --immutable
  check 'real: the install then succeeds' '[ "$rc" -eq 0 ] && [ -f "$at/node_modules/example-package/package.json" ]'
  conf
}

# --- the real network -----------------------------------------------------------------------
if [ "$real" = yes ]; then
  # reach <port> <abstract name>: what answers there, and whether any address outside has a route.
  # Connecting a datagram socket sends nothing; the address is one reserved for documentation.
  cat > "$T/tools/reach" <<'REACH'
#!/usr/bin/python3 -I
import socket, sys
def ask(family, kind, address):
    with socket.socket(family, kind) as s:
        s.settimeout(20)
        try:
            s.connect(address)
            return s.recv(9).decode() if kind == socket.SOCK_STREAM else 'route'
        except OSError as e:
            return type(e).__name__ if e.errno is None else {111: 'refused', 101: 'unreachable'}.get(e.errno, str(e))
print(ask(socket.AF_INET, socket.SOCK_STREAM, ('127.0.0.1', int(sys.argv[1]))),
      ask(socket.AF_UNIX, socket.SOCK_STREAM, '\0' + sys.argv[2]),
      ask(socket.AF_INET, socket.SOCK_DGRAM, ('192.0.2.1', 53)))
REACH
  # serve <file> <abstract name> <folder>: answers on both until the folder has a file net-stop or is gone.
  cat > "$T/tools/serve" <<'SERVE'
#!/usr/bin/python3 -I
import os, select, socket, sys
port_file, name, folder = sys.argv[1:]
tcp = socket.create_server(('127.0.0.1', 0))
local = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
local.bind('\0' + name)
local.listen()
with open(port_file + '.new', 'w') as f:
    f.write(str(tcp.getsockname()[1]))
os.rename(port_file + '.new', port_file)
while os.path.isdir(folder) and not os.path.exists(folder + '/net-stop'):
    for s in select.select([tcp, local], [], [], 0.2)[0]:
        with s.accept()[0] as c:
            c.sendall(b'answer')
SERVE
  chmod +x "$T/tools/reach" "$T/tools/serve"
  name=${T##*/}
  "$T/tools/serve" "$T/port" "$name" "$T" > "$T/serve.log" 2>&1 &
  server=$!
  if wait_for '[ -s "$T/port" ]'; then
    port=$(cat "$T/port")
    printf '#!/bin/sh\nexec %s/tools/reach %s %s\n' "$T" "$port" "$name" > "$T/tools/fake-install"
    outside=$("$T/tools/reach" "$port" "$name")
    check "real: outside, the port, the abstract socket and a route answer ($outside)" '[ "$outside" = "answer answer route" ]'
    closed='refused refused unreachable'
    run reach "$port" "$name"
    check 'real: inside, the same port and abstract socket are closed and no route leads out' '[ "$rc" -eq 0 ] && [ "$(cat "$T/out")" = "$closed" ]'
    run sh -c 'sed 1,2d /proc/net/dev | cut -d: -f1 | tr -d " "; sed 1d /proc/net/route'
    check 'real: loopback is the only network device and there is no route' '[ "$rc" -eq 0 ] && [ "$(cat "$T/out")" = lo ]'
    run sh -c 'serve /tmp/port "$1" /tmp & n=0; until [ -s /tmp/port ] || [ $n -ge 600 ]; do n=$((n + 1)); sleep 0.1; done; reach "$(cat /tmp/port)" "$1"; : > /tmp/net-stop; wait' x "$name"
    check 'real: a server on the own loopback and an own abstract socket of the same name answer' '[ "$rc" -eq 0 ] && [ "$(cat "$T/out")" = "answer answer unreachable" ]'
    run fake-install --now
    check 'real: the same for the install command' '[ "$rc" -eq 0 ] && [ "$(cat "$T/out")" = "$closed" ]'
    (cd "$at" && env FLEET_V2_GATE_LOCK_DIR="$T/locks" installing=yes net= "$W" reach "$port" "$name") > "$T/out" 2> "$T/err" </dev/null
    rc=$?
    check 'real: variables of the caller do not open the network' '[ "$rc" -eq 0 ] && [ "$(cat "$T/out")" = "$closed" ]'
    real_install
  fi
  : > "$T/net-stop"; wait "$server" ${registry:+"$registry"}
fi

if [ "$fails" -ne 0 ]; then echo "gate-sandbox: $fails failure(s)"
elif [ "$real" = yes ]; then echo 'gate-sandbox: all tests passed'
elif [ "$real" = part ]; then echo 'gate-sandbox: the tests passed, but the real install was NOT tested'
else echo 'gate-sandbox: the logic tests passed, the real view was NOT tested'
fi
[ "$fails" -eq 0 ]
