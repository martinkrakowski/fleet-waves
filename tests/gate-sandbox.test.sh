#!/bin/sh
# Tests for bin/gate-sandbox. Linux only (skips elsewhere). Two parts:
#   - logic, with a recording stand-in for bubblewrap: needs no sandbox support, runs everywhere;
#   - the real view, with the installed bubblewrap: prints a SKIP line where it cannot start.
# The wrapper has no switch that relaxes its ownership rule. The tests run a COPY in which only the
# four constants at the top are replaced (configuration path, required owner, folder where the
# ownership walk ends, sandbox program), so no test needs root and the shipped file stays strict.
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

# copy <target> <owner> <sandbox program>
copy() {
  sed -e "s|^readonly CONFIG=.*|readonly CONFIG=$CONF|" -e "s|^readonly OWNER=.*|readonly OWNER=$2|" \
    -e "s|^readonly TOP=.*|readonly TOP=$T|" -e "s|^readonly BWRAP=.*|readonly BWRAP=$3|" "$SCRIPT" > "$1"
  chmod 755 "$1"
}
conf() { # writes the good configuration, then any extra lines
  {
    echo '# a comment'
    echo "slot $T/lib/gate-slot"
    echo "path $T/tools:/usr/bin:/bin"
    echo "worktrees $T/trees"
    echo "scratch $T/scratch"
    for d in /usr /bin /sbin /lib /lib64; do [ ! -e $d ] || echo "ro $d"; done
    echo "ro $T/tools"
    echo "ro $T/clone/.git"
    echo "rw $T/cache"
    echo 'install fake-install --now'
    echo "install-rw $T/pkgs"
    for l in "$@"; do printf '%s\n' "$l"; done
  } > "$CONF"
}
W=$T/lib/view
# run <command...>: the copy, in the worktree $at; output in $T/out and $T/err, code in $rc
at=$T/trees/one
run() {
  rm -f "$T"/args.* "$T/calls" "$T/ran"
  (cd "$at" && FLEET_V2_GATE_LOCK_DIR=$T/locks FLEET_V2_GATE_POLL_SECONDS=1 "$W" "$@") > "$T/out" 2> "$T/err" </dev/null
  rc=$?
}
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
[ "\$(cat "$T/fail-at" 2>/dev/null)" != "\$n" ] || { echo 'stand-in: cannot start' >&2; exit 1; }
if [ "\$(cat "$T/swap-git-at" 2>/dev/null)" = "\$n" ]; then mv "$T/trees/one/.git" "$T/git.saved"; ln -s "$T/private/created" "$T/trees/one/.git"; fi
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
conf
copy "$W" "$me" "$T/lib/stand-in"
check 'the copy under test differs from the shipped file in the four constants only' \
  '[ "$(diff "$SCRIPT" "$W" | grep -c "^>")" -eq 4 ] && [ "$(diff "$SCRIPT" "$W" | grep "^>" | grep -c "^> readonly [A-Z]*=")" -eq 4 ]'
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
bad_line 'an install folder that does not exist, for any command' "install-rw $T/none" 'does not exist'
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
check 'the package folder is writable for the install command' '[ "$rc" -eq 0 ] && [ "$(grep -x -B2 "$T/pkgs" "$T/args.2" | head -n 1)" = --bind-fd ]'
run fake-install --now --else
check 'the package folder is absent for any other command' '[ "$rc" -eq 0 ] && ! grep -qx "$T/pkgs" "$T/args.2"'

# The network
own_net() { # <start>: that start asked for a network of its own, once, and for nobody else's
  [ "$(head_of "$T/args.$1" | grep -cx -e --unshare-net)" -eq 1 ] && ! head_of "$T/args.$1" | grep -qxE -e '--(share-net|unshare-all)'
}
run true
check 'a command gets an empty network of its own, in the trial start and in the real one' '[ "$rc" -eq 0 ] && own_net 1 && own_net 2'
yarn_offline() { # <start>: that start sets the variable of Yarn once, to 0
  [ "$(head_of "$T/args.$1" | grep -x -A1 YARN_ENABLE_NETWORK | tr '\n' ' ')" = 'YARN_ENABLE_NETWORK 0 ' ]
}
YARN_ENABLE_NETWORK=1; export YARN_ENABLE_NETWORK
run fake-install --now
unset YARN_ENABLE_NETWORK
check 'the install command gets an empty network too, in the trial start and in the real one' \
  '[ "$rc" -eq 0 ] && [ "$(cat "$T/out")" = installed ] && [ "$(cat "$T/calls")" = 2 ] && own_net 1 && own_net 2'
check 'the install command runs with the network of Yarn off, whatever the caller sets' 'yarn_offline 1 && yarn_offline 2'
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
ordinary() { ! head_of "$T/args.$1" | grep -qxE "$T/pkgs|YARN_ENABLE_NETWORK"; } # <start>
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
    how=$2 dir=$3 home=/nohome scratch=/noscratch trees=() shown=() mounts=() pins=() installing=no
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

# --- the real view --------------------------------------------------------------------------
real=yes
if ! /usr/bin/bwrap --unshare-user --unshare-pid --ro-bind / / true 2>/dev/null; then
  real=no
  echo 'SKIP gate-sandbox: the tests of the real view did not run, bubblewrap is missing or cannot start here'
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
data = json.dumps({'name': 'example-package', 'version': '1.0.0'}).encode()
packed = io.BytesIO()
with tarfile.open(fileobj=packed, mode='w:gz') as t:
    entry = tarfile.TarInfo('package/package.json')
    entry.size = len(data)
    t.addfile(entry, io.BytesIO(data))
class Answer(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        url = 'http://127.0.0.1:%d/example-package/-/example-package-1.0.0.tgz' % self.server.server_port
        about = {'name': 'example-package', 'dist-tags': {'latest': '1.0.0'},
                 'versions': {'1.0.0': {'name': 'example-package', 'version': '1.0.0', 'dist': {'tarball': url}}}}
        body = packed.getvalue() if self.path.endswith('.tgz') else json.dumps(about).encode()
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
  # The script of the project runs during the install and records what it reaches. The settings of
  # the project ask for the network.
  printf '{"name":"example","packageManager":"yarn@%s","dependencies":{"example-package":"1.0.0"},"scripts":{"postinstall":"reach %s %s > reached"}}\n' \
    "$yarn" "$port" "$name" > "$at/package.json"
  printf 'nodeLinker: node-modules\nenableTelemetry: false\nenableNetwork: true\nunsafeHttpWhitelist: ["127.0.0.1"]\nnpmRegistryServer: "http://127.0.0.1:%s"\n' \
    "$(cat "$T/registry-port")" > "$at/.yarnrc.yml"
  : > "$at/yarn.lock" # makes this folder a project of its own, whatever lies above it
  mkdir "$T/yarn" "$T/checkout"
  set -- 'install yarn install --immutable' "path $T/tools:$node/bin:/usr/bin:/bin" "ro $corepack" "set COREPACK_HOME $corepack" \
    "install-rw $T/yarn" "set YARN_GLOBAL_FOLDER $T/yarn"
  case $node in /usr | /usr/*) ;; *) set -- "$@" "ro $node" ;; esac
  conf "$@"
  fill() { # <folder> <arguments of the install>: the trusted step, outside the view
    (cd "$1" && shift && PATH=$T/tools:$node/bin:$PATH COREPACK_HOME=$corepack YARN_GLOBAL_FOLDER=$T/yarn yarn install "$@") > "$T/err" 2>&1 </dev/null
    rc=$?
  }
  package() { ls "$T/yarn/cache" | grep -q '^example-package-npm-1.0.0-'; }
  fill "$at" --no-immutable
  check 'real: outside, the install fills the cache and its script reaches the host' '[ "$rc" -eq 0 ] && package && [ "$(cat "$at/reached")" = "$outside" ]'
  rm -rf "$at/node_modules" "$at/reached"
  run yarn install --immutable
  check 'real: the install succeeds from the cache' '[ "$rc" -eq 0 ] && [ -f "$at/node_modules/example-package/package.json" ]'
  check 'real: during it a port and an abstract socket of the host are closed and no route leads out' '[ "$(cat "$at/reached")" = "$closed" ]'
  rm -rf "$at/node_modules" "$T/yarn/cache"/example-package-npm-*
  YARN_ENABLE_NETWORK=1; export YARN_ENABLE_NETWORK
  run yarn install --immutable
  unset YARN_ENABLE_NETWORK
  check "real: a package missing from the cache gives Yarn's own code and names the package" \
    '[ "$rc" -eq 1 ] && ! grep -qF "$LINE" "$T/err" && grep "YN0080.*example-package@npm:1.0.0: Request to .* has been blocked because of your configuration settings" "$T/out" >/dev/null'
  cp "$at/package.json" "$at/yarn.lock" "$at/.yarnrc.yml" "$T/checkout"
  fill "$T/checkout" --immutable --mode=skip-build
  check 'real: the step of the runbook fills the cache and runs no script' '[ "$rc" -eq 0 ] && package && [ ! -e "$T/checkout/reached" ]'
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
