#!/bin/sh
# Tests for bin/agy-round. Nothing here reaches a host: fake `ssh`, `scp` and `sleep` are first
# on PATH, and the "container" is a real mirror tree under the temp dir (AGY_ROUND_ROOT points
# straight at it), so `prepare` and `fetch` run real git against local repos while the fake ssh
# never contacts anything. The fake ssh executes the single-quoted remote command after
# reconstructing its argv (eval), which is also how the quoting checks prove intactness.
# Run it as `sh`, `dash` or `zsh tests/agy-round.test.sh`.
set -u
[ -n "${ZSH_VERSION:-}" ] && emulate sh
here=$(cd "$(dirname "$0")/.." && pwd)
self=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
SCRIPT=${AGY_ROUND_TEST_SCRIPT:-$here/bin/agy-round}
RUNSH=${AGY_ROUND_TEST_SH:-sh}
T=$(mktemp -d "${TMPDIR:-/tmp}/agy-round-test.XXXXXX") || exit 1
T=$(cd "$T" && pwd -P)
mkdir -p "$T/bin" "$T/container"
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
finish() {
  rm -rf "$T"
}
trap finish EXIT

# Write a fake tool from a heredoc: the heredoc is quoted so every $ stays literal, then the
# __T__ placeholder is substituted with the temp dir by awk (POSIX).
fakefrom() { # $1: target name, $2: heredoc source file
  awk -v t="$T" '{ gsub(/__T__/, t); print }' "$2" > "$T/bin/$1"
  chmod +x "$T/bin/$1"
}

run() { # runs the script, keeps stdout/stderr/exit in $T/o $T/e $T/rc
  "$RUNSH" "$SCRIPT" "$@" > "$T/o" 2> "$T/e"
  echo $? > "$T/rc"
}
rc() { cat "$T/rc"; }

# The fake ssh: logs its argv, then simulates the lane host (or the guard host). It evaluates the
# single-quoted remote command string to recover the exact argv (the script's shq quoting is what
# makes this faithful), appends that to $T/ssh-decoded.log and answers from fixture files or env
# knobs. Git transport (`git-receive-pack`/`git-upload-pack`) is served by the real git against
# the mirror tree, so `prepare`/`fetch` run real git end to end.
cat > "$T/ssh.src" <<'FAKESSH'
#!/bin/sh
printf '%s\n' "$@" >> "__T__/ssh.log"
dest=''
skip=0
cmd=''
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in
    -o) skip=1 ;;
    -o=*) ;;
    -*) ;;
    *) if [ -z "$dest" ]; then dest=$a; else cmd="$cmd $a"; fi ;;
  esac
done
cmd=${cmd# }
case "$dest" in
  guard)
    n=$(cat "__T__/guard-count" 2>/dev/null || echo 0)
    n=$((n + 1)); echo "$n" > "__T__/guard-count"
    fail_on=$(cat "__T__/guard-fail-on" 2>/dev/null || echo 0)
    [ -n "$fail_on" ] && [ "$n" = "$fail_on" ] && exit 1
    exit 0
    ;;
esac
run_one() {
  eval "set -- $1"
  printf '%s\n' "$@" >> "__T__/ssh-decoded.log"
  case "$1" in
    git)
      shift
      sub=''; skipnext=0
      for a in "$@"; do
        if [ "$skipnext" = 1 ]; then skipnext=0; continue; fi
        case "$a" in
          -C | -c) skipnext=1 ;;
          -*) ;;
          *) sub=$a; break ;;
        esac
      done
      # Every argument and stdin reach the real git; the knobs below only replace an answer.
      case "$sub" in
        init) mkdir -p "$(dirname "$3")"; git -c init.defaultBranch=main "$@" ;;
        check-ignore)
          [ -f "__T__/ignore-err" ] && exit 255
          [ ! -f "__T__/ignore-fail" ]
          ;;
        status)
          [ -f "__T__/status-fail" ] && exit 255
          git "$@"
          ;;
        config)
          [ -f "__T__/config-fail" ] && exit 255
          if [ -f "__T__/config-listing" ]; then cat "__T__/config-listing"; else git "$@"; fi
          ;;
        ls-files)
          if [ -f "__T__/index-listing" ]; then cat "__T__/index-listing"; else git "$@"; fi
          ;;
        *) git "$@" ;;
      esac
      ;;
    agy-run)
      printf '%s\n' "$@" >> "__T__/agyrun.log"
      d=''; prev=''
      for a in "$@"; do [ "$prev" = --dir ] && d=$a; prev=$a; done
      if [ -f "__T__/agy-make-changes" ] && [ -n "$d" ]; then
        if [ -f "$d/a.ts" ]; then echo 'change' >> "$d/a.ts"; else echo 'change' > "$d/new.md"; fi
      fi
      if [ -f "__T__/agy-out" ]; then cat "__T__/agy-out"; fi
      rc=$(cat "__T__/agyrc" 2>/dev/null)
      exit "${rc:-0}"
      ;;
    sh)
      [ -f "__T__/shape-fail" ] && exit 255
      shift; sh "$@"
      ;;
    mkdir) shift; mkdir -p "$@" ;;
    rm) shift; rm -f "$@" ;;
    git-receive-pack)
      [ -f "__T__/push-fail" ] && exit 1
      printf '%s\n' "${GIT_SSH_COMMAND:-}" > "__T__/push-git-ssh-cmd"
      shift; mkdir -p "$(dirname "$1")"
      [ -d "$1" ] || git init -q "$1"
      exec git receive-pack "$1"
      ;;
    git-upload-pack)
      printf '%s\n' "${GIT_SSH_COMMAND:-}" > "__T__/fetch-git-ssh-cmd"
      shift; exec git upload-pack "$1"
      ;;
    test) shift; [ "$1" = -e ] && shift; test -e "$1" ;;
    *) exit 127 ;;
  esac
}
while [ -n "$cmd" ]; do
  case "$cmd" in
    *' && '*) one=${cmd%% && *}; cmd=${cmd#* && } ;;
    *) one=$cmd; cmd='' ;;
  esac
  run_one "$one" || exit $?
done
FAKESSH
fakefrom ssh "$T/ssh.src"

# The fake scp: copies the local file into the mirror tree under the container root.
cat > "$T/scp.src" <<'FAKESCP'
#!/bin/sh
printf '%s\n' "$@" >> "__T__/scp.log"
local=''; remote=''; skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in
    -o) skip=1 ;;
    -o=* | -q | -*) ;;
    *:*) remote=$a ;;
    *) local=$a ;;
  esac
done
rpath=${remote#*:}
mkdir -p "$(dirname "$rpath")"
cp "$local" "$rpath"
FAKESCP
fakefrom scp "$T/scp.src"

# The fake sleep: makes the settle wait instant.
cat > "$T/sleep.src" <<'FAKESLEEP'
#!/bin/sh
printf '%s\n' "$@" >> "__T__/sleep.log"
[ ! -f "__T__/sleep-fail" ]
FAKESLEEP
fakefrom sleep "$T/sleep.src"

rm -f "$T/ssh.src" "$T/scp.src" "$T/sleep.src"

PATH="$T/bin:$PATH"
export PATH

# No git here starts background maintenance, the receiving side of a push included.
printf '[maintenance]\n\tauto = false\n[receive]\n\tautogc = false\n' > "$T/gitconfig"
export GIT_CONFIG_GLOBAL="$T/gitconfig"
export GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t
export GIT_AUTHOR_EMAIL=t@example.invalid
export GIT_COMMITTER_NAME=t
export GIT_COMMITTER_EMAIL=t@example.invalid
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0=commit.gpgsign
export GIT_CONFIG_VALUE_0=false

export AGY_ROUND_SSH=lane
export AGY_ROUND_ROOT="$T/container"
export AGY_ROUND_GUARD_SSH=guard
export AGY_ROUND_GUARD_CMD='the-guard-cmd'
export AGY_ROUND_SETTLE=0

# A real throwaway repo for `prepare --from` (and a brief/commit message fixture).
mkdir -p "$T/from"
(
  cd "$T/from" || exit 1
  git init -q .
  git config user.email t@example.invalid
  git config user.name t
  printf '%s\n' '/.lane/' > .gitignore
  echo 'export const a = 1;' > a.ts
  git add .
  git -c commit.gpgsign=false commit -q -m init
  git branch -M main
  git branch feat/x
  git branch b
)
echo 'brief body' > "$T/brief.md"
echo 'commit message' > "$T/msg"

# A mirror container clone with a tracked file, gitignored .lane/ and a commit.
mkcontainer() {
  (
    mkdir -p "$T/container/$1"
    cd "$T/container/$1" || exit 1
    git init -q .
    git config user.email t@example.invalid
    git config user.name t
    printf '%s\n' '/.lane/' > .gitignore
    echo 'export const a = 1;' > a.ts
    git add .
    git -c commit.gpgsign=false commit -q -m init
  )
}

echo '# guards'
check 'script under test exists' '[ -f "$SCRIPT" ]'
check 'fake ssh is first on PATH' '[ "$(command -v ssh)" = "$T/bin/ssh" ]'
[ "$fails" = 0 ] || exit 1

echo '# missing env variables (exit 2 naming the variable)'
for v in AGY_ROUND_SSH AGY_ROUND_ROOT AGY_ROUND_GUARD_SSH AGY_ROUND_GUARD_CMD; do
  env -u "$v" "$RUNSH" "$SCRIPT" run --name n --model m --brief .lane/x.md > "$T/o" 2> "$T/e"; echo $? > "$T/rc"
  check "missing $v is a usage error (2) naming the variable" '[ "$(rc)" = 2 ] && grep -q "'$v'" "$T/e"'
done

echo '# validation'
nl='
'
run prepare --name ../x --branch b --brief "$T/brief.md" --from "$T/from"
check 'a bad --name (../x) is a usage error (2)' '[ "$(rc)" = 2 ]'
run prepare --name A --branch b --brief "$T/brief.md" --from "$T/from"
check 'a bad --name (A) is a usage error (2)' '[ "$(rc)" = 2 ]'
run prepare --name '' --branch b --brief "$T/brief.md" --from "$T/from"
check 'an empty --name is a usage error (2)' '[ "$(rc)" = 2 ]'
run prepare --name n --branch 'weird branch' --brief "$T/brief.md" --from "$T/from"
check 'a bad --branch is a usage error (2)' '[ "$(rc)" = 2 ]'
run prepare --name n --branch b --from "$T/from"
check 'prepare without --brief is a usage error (2)' '[ "$(rc)" = 2 ]'
run prepare --name n --branch b --brief "$T/no-such.md" --from "$T/from"
check 'prepare with a missing --brief file is a usage error (2)' '[ "$(rc)" = 2 ]'
run prepare --name n --branch b --brief "$T/from" --from "$T/from"
check 'prepare with a directory --brief is a usage error (2)' '[ "$(rc)" = 2 ]'
echo 'x' > "$T/bad;brief.md"
run prepare --name n --branch b --brief "$T/bad;brief.md" --from "$T/from"
check 'prepare with a bad brief basename is a usage error (2)' '[ "$(rc)" = 2 ]'
run run --name n --model "ok${nl}id" --brief .lane/x.md
check 'a newline in --model is a usage error (2)' '[ "$(rc)" = 2 ]'
run run --name n --model m --timeout "45m${nl}id" --brief .lane/x.md
check 'a newline in --timeout is a usage error (2)' '[ "$(rc)" = 2 ]'
run run --name "n${nl}id" --model m --brief .lane/x.md
check 'a newline in --name is a usage error (2)' '[ "$(rc)" = 2 ]'
run prepare --name n --branch "b${nl}id" --brief "$T/brief.md" --from "$T/from"
check 'a newline in --branch is a usage error (2)' '[ "$(rc)" = 2 ]'
run run --name n --model m --brief ".lane/x${nl}id.md"
check 'a newline in --brief is a usage error (2)' '[ "$(rc)" = 2 ]'
run commit --name n --message-file "$T/msg" -- "a${nl}id.ts"
check 'a newline in a commit path is a usage error (2)' '[ "$(rc)" = 2 ]'
run run --name n --model '-bad' --brief .lane/x.md
check 'a bad --model (-bad) is a usage error (2)' '[ "$(rc)" = 2 ]'
run run --name n --model 'bad;id' --brief .lane/x.md
check 'a bad --model (bad;id) is a usage error (2)' '[ "$(rc)" = 2 ]'
run run --name n --model m --timeout 45x --brief .lane/x.md
check 'a bad --timeout (45x) is a usage error (2)' '[ "$(rc)" = 2 ]'
AGY_ROUND_ROOT=rel/root "$RUNSH" "$SCRIPT" run --name n --model m --brief .lane/x.md > "$T/o" 2> "$T/e"; echo $? > "$T/rc"
check 'a relative AGY_ROUND_ROOT is a usage error (2) naming AGY_ROUND_ROOT' '[ "$(rc)" = 2 ] && grep -q "AGY_ROUND_ROOT" "$T/e"'
AGY_ROUND_ROOT='/tmp/bad;root' "$RUNSH" "$SCRIPT" run --name n --model m --brief .lane/x.md > "$T/o" 2> "$T/e"; echo $? > "$T/rc"
check 'a shell-active AGY_ROUND_ROOT is a usage error (2) naming AGY_ROUND_ROOT' '[ "$(rc)" = 2 ] && grep -q "AGY_ROUND_ROOT" "$T/e"'
AGY_ROUND_SETTLE=20s "$RUNSH" "$SCRIPT" run --name n --model m --brief .lane/x.md > "$T/o" 2> "$T/e"; echo $? > "$T/rc"
check 'a bad AGY_ROUND_SETTLE (20s) is a usage error (2) naming AGY_ROUND_SETTLE and never invokes agy-run' '[ "$(rc)" = 2 ] && grep -q "AGY_ROUND_SETTLE" "$T/e" && [ ! -f "$T/agyrun.log" ]'
run run --name n --model m --brief x.md
check 'a run brief outside .lane/ is a usage error (2)' '[ "$(rc)" = 2 ]'
run run --name n --model m --brief .lane/../x
check 'a run brief with .. is a usage error (2)' '[ "$(rc)" = 2 ]'
run run --name n --brief .lane/x.md
check 'run without --model is a usage error (2)' '[ "$(rc)" = 2 ]'
run commit --name n --message-file "$T/msg" -- .lane/x
check 'commit refusing .lane/x is a usage error (2)' '[ "$(rc)" = 2 ]'
run commit --name n --message-file "$T/msg" -- ./.lane/x
check 'commit refusing ./.lane/x is a usage error (2)' '[ "$(rc)" = 2 ]'
run commit --name n --message-file "$T/msg" -- .git/config
check 'commit refusing .git/config is a usage error (2)' '[ "$(rc)" = 2 ]'
run commit --name n --message-file "$T/msg" -- foo/.git/config
check 'commit refusing foo/.git/config is a usage error (2)' '[ "$(rc)" = 2 ]'
run commit --name n --message-file "$T/msg" -- ../x
check 'commit refusing ../x is a usage error (2)' '[ "$(rc)" = 2 ]'
run commit --name n --message-file "$T/msg" -- a/../b
check 'commit refusing a/../b is a usage error (2)' '[ "$(rc)" = 2 ]'
run commit --name n --message-file "$T/msg" -- ./
check 'commit refusing ./ is a usage error (2)' '[ "$(rc)" = 2 ]'
run commit --name n --message-file "$T/msg" -- /abs/path
check 'commit refusing /abs/path is a usage error (2)' '[ "$(rc)" = 2 ]'
run commit --name n --message-file "$T/msg" -- 'a b.ts'
check 'commit refusing a path with spaces is a usage error (2)' '[ "$(rc)" = 2 ]'
run commit --name n --message-file "$T/msg"
check 'commit with no paths is a usage error (2)' '[ "$(rc)" = 2 ]'
check 'no fake ssh ran during validation' '[ ! -s "$T/ssh.log" ]'

mkcontainer n
echo '# run: guard before'
rm -f "$T/agyrun.log"; : > "$T/guard-count"; echo 1 > "$T/guard-fail-on"
run run --name n --model m --brief .lane/x.md
check 'guard failing before the run is 1' '[ "$(rc)" = 1 ] && grep -q "hash check failed before the run" "$T/e"'
check 'agy-run is never invoked when the guard fails before' '[ ! -f "$T/agyrun.log" ]'

echo '# run: guard after'
rm -f "$T/agyrun.log"; : > "$T/guard-count"; echo 2 > "$T/guard-fail-on"
run run --name n --model m --brief .lane/x.md
check 'guard failing after the run is 1' '[ "$(rc)" = 1 ] && grep -q "hash check failed after the run" "$T/e"'
check 'agy-run ran before the after-guard failed' '[ -f "$T/agyrun.log" ]'
rm -f "$T/guard-fail-on" "$T/agyrun.log"; : > "$T/guard-count"; touch "$T/sleep-fail"
run run --name n --model m --brief .lane/x.md
check 'a failing sleep exits 1 with settle wait failed and does not run the after-guard' '[ "$(rc)" = 1 ] && grep -q "settle wait failed" "$T/e" && [ "$(cat "$T/guard-count")" = 1 ]'
rm -f "$T/sleep-fail"

echo '# run: exact flags and results'
rm -f "$T/guard-fail-on" "$T/agy-make-changes"; : > "$T/guard-count"; rm -f "$T/agyrun.log"
run run --name n --model m --brief .lane/x.md
check 'run with no changes is 1 and says no edits' '[ "$(rc)" = 1 ] && grep -q "no edits" "$T/e"'
touch "$T/status-fail"; : > "$T/guard-count"; rm -f "$T/agyrun.log"
run run --name n --model m --brief .lane/x.md
check 'a failing status ssh exits 1 with could not read status, not no edits' '[ "$(rc)" = 1 ] && grep -q "could not read the clone'\''s status" "$T/e" && ! grep -q "no edits" "$T/e"'
echo 23 > "$T/agyrc"; : > "$T/guard-count"; rm -f "$T/agyrun.log"
run run --name n --model m --brief .lane/x.md
check 'a failing status ssh after a failed agy-run keeps agy-run'\''s exit code' '[ "$(rc)" = 23 ] && grep -q "could not read the clone'\''s status" "$T/e"'
rm -f "$T/status-fail" "$T/agyrc"
touch "$T/agy-make-changes"; : > "$T/guard-count"; rm -f "$T/agyrun.log"
run run --name n --model prov/model-x --brief .lane/x.md
check 'a run with edits exits 0' '[ "$(rc)" = 0 ]'
check 'agy-run is passed --mode full' 'grep -A1 -x -- "--mode" "$T/agyrun.log" | grep -qx full'
check 'agy-run is passed --isolation-declared' 'grep -qx -- "--isolation-declared" "$T/agyrun.log"'
check 'agy-run is passed --sandbox' 'grep -qx -- "--sandbox" "$T/agyrun.log"'
check 'agy-run is passed --ephemeral-home' 'grep -qx -- "--ephemeral-home" "$T/agyrun.log"'
check 'agy-run gets exactly the documented argv, nothing more' '[ "$(cat "$T/agyrun.log" | tr "\n" " ")" = "agy-run --dir $T/container/n --model prov/model-x --mode full --isolation-declared --sandbox --timeout 45m --brief .lane/x.md --ephemeral-home " ]'
# AGY_ROUND_SHARED_HOME=1 is the operator's opt-out, back to the host's own agy home.
touch "$T/agy-make-changes"; : > "$T/guard-count"; rm -f "$T/agyrun.log"
env AGY_ROUND_SHARED_HOME=1 "$RUNSH" "$SCRIPT" run --name n --model prov/model-x --brief .lane/x.md > "$T/o" 2> "$T/e"
echo $? > "$T/rc"
check 'the shared-home opt-out exits 0' '[ "$(rc)" = 0 ]'
check 'the opt-out passes no --ephemeral-home' '! grep -qx -- "--ephemeral-home" "$T/agyrun.log"'
check 'agy-run is never passed --dangerously-skip-permissions' '[ -s "$T/agyrun.log" ] && ! grep -q "dangerously" "$T/agyrun.log"'
check 'the run prints git status --porcelain' 'grep -q -- "--- git status --porcelain ---" "$T/o"'
check 'the run prints git diff --stat' 'grep -q -- "--- git diff --stat ---" "$T/o"'

echo '# prepare'
mkcontainer c1
run prepare --name c1 --branch b --brief "$T/brief.md" --from "$T/from"
check 'prepare refuses an existing clone (75)' '[ "$(rc)" = 75 ] && grep -q "already exists" "$T/e"'
: > "$T/scp.log"; rm -f "$T/push-git-ssh-cmd"
run prepare --name p --branch feat/x --brief "$T/brief.md" --from "$T/from"
check 'prepare exits 0' '[ "$(rc)" = 0 ]'
check 'prepare runs scp with -o BatchMode=yes' 'grep -A1 -x -- "-o" "$T/scp.log" | grep -qx "BatchMode=yes"'
check 'prepare sets GIT_SSH_COMMAND for git push' '[ "$(cat "$T/push-git-ssh-cmd" 2>/dev/null)" = "ssh -o BatchMode=yes" ]'
check 'prepare prints the clone log' 'grep -q "init" "$T/o"'
check 'prepare prints the brief path for run' 'grep -qx ".lane/brief.md" "$T/o"'
check 'the clone is on the pushed branch' '[ "$(git -C "$T/container/p" rev-parse --abbrev-ref HEAD)" = feat/x ]'
check 'the brief landed in the clone .lane' '[ -f "$T/container/p/.lane/brief.md" ]'
run prepare --name p-main --branch main --brief "$T/brief.md" --from "$T/from"
check 'prepare --branch main succeeds and the clone ends on main' '[ "$(rc)" = 0 ] && [ "$(git -C "$T/container/p-main" rev-parse --abbrev-ref HEAD)" = main ]'
touch "$T/push-fail"
run prepare --name p-retry --branch feat/x --brief "$T/brief.md" --from "$T/from"
check 'a failing push exits 1 and leaves no directory' '[ "$(rc)" = 1 ] && [ ! -e "$T/container/p-retry" ]'
rm -f "$T/push-fail"
run prepare --name p-retry --branch feat/x --brief "$T/brief.md" --from "$T/from"
check 'a second prepare with the same name after a failing push does not exit 75' '[ "$(rc)" = 0 ]'
touch "$T/ignore-fail"
run prepare --name p-unignored --branch feat/x --brief "$T/brief.md" --from "$T/from"
check 'prepare when check-ignore fails (1) exits 1 with brief path is not gitignored' '[ "$(rc)" = 1 ] && grep -q "brief path is not gitignored" "$T/e"'
rm -f "$T/ignore-fail"
touch "$T/ignore-err"
run prepare --name p-ignerr --branch feat/x --brief "$T/brief.md" --from "$T/from"
check 'prepare when check-ignore has a connection failure exits 1 with could not check' '[ "$(rc)" = 1 ] && grep -q "could not check the brief path" "$T/e" && ! grep -q "not gitignored" "$T/e"'
rm -f "$T/ignore-err"

echo '# prepare pushes the named branch, never HEAD'
git -C "$T/from" checkout -q -b feat/other
echo 'export const b = 2;' > "$T/from/b.ts"
git -C "$T/from" add b.ts
git -C "$T/from" -c commit.gpgsign=false commit -q -m 'other work'
want=$(git -C "$T/from" rev-parse refs/heads/feat/x)
head=$(git -C "$T/from" rev-parse HEAD)

run prepare --name p-named --branch feat/x --brief "$T/brief.md" --from "$T/from"
check 'prepare with another branch checked out exits 0' '[ "$(rc)" = 0 ]'
check 'the container branch is the named branch'\''s commit, not HEAD' '[ "$(git -C "$T/container/p-named" rev-parse refs/heads/feat/x)" = "$want" ] && [ "$want" != "$head" ]'
check 'the container never receives the checked-out branch'\''s commit' '! git -C "$T/container/p-named" cat-file -e "$head^{commit}" 2>/dev/null'

: > "$T/ssh.log"; : > "$T/scp.log"
run prepare --name p-missing --branch feat/missing --brief "$T/brief.md" --from "$T/from"
check 'a branch missing from --from is a usage error (2) naming the branch' '[ "$(rc)" = 2 ] && grep -q "feat/missing" "$T/e" && grep -q "does not exist" "$T/e"'
check 'a missing branch reaches no host' '[ ! -s "$T/ssh.log" ] && [ ! -s "$T/scp.log" ]'
check 'a missing branch leaves no clone' '[ ! -e "$T/container/p-missing" ]'

mkdir -p "$T/not-a-repo"
run prepare --name p-norepo --branch feat/x --brief "$T/brief.md" --from "$T/not-a-repo"
check '--from that is not a git repository is a usage error (2)' '[ "$(rc)" = 2 ] && [ ! -e "$T/container/p-norepo" ]'

git -C "$T/from" tag v-example
run prepare --name p-tag --branch v-example --brief "$T/brief.md" --from "$T/from"
check 'a tag of the same name is not a branch (2)' '[ "$(rc)" = 2 ]'

git -C "$T/from" checkout -q main

echo '# commit'
mkcontainer cm1
mkdir -p "$T/container/cm1/.lane"
echo 'edited' >> "$T/container/cm1/a.ts"
: > "$T/scp.log"
run commit --name cm1 --message-file "$T/msg" -- ./a.ts
check 'commit exits 0' '[ "$(rc)" = 0 ]'
check 'commit really commits the change with the message subject' '[ -z "$(git -C "$T/container/cm1" status --porcelain -- a.ts)" ] && git -C "$T/container/cm1" log -1 --format=%s | grep -qx "$(head -1 "$T/msg")"'

mkcontainer cm2
echo 'edited' >> "$T/container/cm2/a.ts"
printf 'subject  \n\n\n# kept line\n\tbody \047 $x `y`\n' > "$T/msg-bytes"
: > "$T/scp.log"
# A cleanup mode set outside the clone must not change the message either.
GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_1=commit.cleanup GIT_CONFIG_VALUE_1=strip \
  "$RUNSH" "$SCRIPT" commit --name cm2 --message-file "$T/msg-bytes" -- a.ts > "$T/o" 2> "$T/e"
echo $? > "$T/rc"
git -C "$T/container/cm2" cat-file commit HEAD | sed '1,/^$/d' > "$T/msg-got"
check 'commit writes no file into the clone and keeps the message byte for byte' '[ "$(rc)" = 0 ] && cmp -s "$T/msg-bytes" "$T/msg-got" && [ ! -s "$T/scp.log" ] && [ ! -e "$T/container/cm2/.lane" ] && [ -z "$(git -C "$T/container/cm2" status --porcelain --ignored)" ]'

mkcontainer cm3
echo 'edited' >> "$T/container/cm3/a.ts"
: > "$T/empty-msg"
run commit --name cm3 --message-file "$T/empty-msg" -- a.ts
check 'an empty message file exits 1 and commits nothing' '[ "$(rc)" = 1 ] && [ "$(git -C "$T/container/cm3" rev-list --count HEAD)" = 1 ]'

# Next.js App Router bracket paths ([id]) are allowed and reach git as literal
# pathspecs so they are never expanded as globs.
bkpath='apps/web/src/app/projects/[id]/page.tsx'
rm -f "$T/ssh-decoded.log"
: > "$T/ssh.log"
mkcontainer cmb
mkdir -p "$T/container/cmb/apps/web/src/app/projects/[id]"
echo 'export const p = 1;' > "$T/container/cmb/apps/web/src/app/projects/[id]/page.tsx"
git -C "$T/container/cmb" add .
git -C "$T/container/cmb" -c commit.gpgsign=false commit -q -m init
echo 'edited' >> "$T/container/cmb/apps/web/src/app/projects/[id]/page.tsx"
run commit --name cmb --message-file "$T/msg" -- "$bkpath"
check 'commit accepts a Next.js bracket path and exits 0' '[ "$(rc)" = 0 ]'
check 'the recorded remote command carries --literal-pathspecs' 'grep -Eq -- "--literal-pathspecs" "$T/ssh.log"'
check 'the recorded remote command single-quotes the bracket path' 'grep -Fq "'\''$bkpath'\''" "$T/ssh.log"'
check 'the decoded add argv includes --literal-pathspecs' 'grep -qx -- "--literal-pathspecs" "$T/ssh-decoded.log"'
check 'the bracket file is committed' 'git -C "$T/container/cmb" ls-tree -r HEAD --name-only | grep -Fq "$bkpath"'
check 'the bracketed change is fully committed' '[ -z "$(git -C "$T/container/cmb" status --porcelain)" ]'
run commit --name n --message-file "$T/msg" -- 'a*b.ts'
check 'commit refusing a path with * is a usage error (2)' '[ "$(rc)" = 2 ]'
run commit --name n --message-file "$T/msg" -- 'a?b.ts'
check 'commit refusing a path with ? is a usage error (2)' '[ "$(rc)" = 2 ]'
run commit --name n --message-file "$T/msg" -- 'a{b.ts'
check 'commit refusing a path with { is a usage error (2)' '[ "$(rc)" = 2 ]'
run commit --name n --message-file "$T/msg" -- 'a}b.ts'
check 'commit refusing a path with } is a usage error (2)' '[ "$(rc)" = 2 ]'
run commit --name n --message-file "$T/msg" -- 'a\b.ts'
check 'commit refusing a path with a backslash is a usage error (2)' '[ "$(rc)" = 2 ]'
run commit --name n --message-file "$T/msg" -- 'a b.ts'
check 'commit refusing a path with a space is a usage error (2)' '[ "$(rc)" = 2 ]'

echo '# programs named in the clone'
marker="$T/marker"
printf '#!/bin/sh\necho ran >> "%s"\nexit 1\n' "$marker" > "$T/mark"
chmod +x "$T/mark"
mkcontainer mk
git -C "$T/container/mk" config core.fsmonitor "$T/mark"
git -C "$T/container/mk" config diff.external "$T/mark"
for h in post-index-change pre-commit; do cp "$T/mark" "$T/container/mk/.git/hooks/$h"; done
rm -f "$marker" "$T/ssh-decoded.log"
# The listing is made to look clean, so the fixed settings alone have to hold.
printf 'core.bare\0' > "$T/config-listing"
touch "$T/agy-make-changes"; : > "$T/guard-count"
run run --name mk --model m --brief .lane/x.md
run_rc=$(rc)
run commit --name mk --message-file "$T/msg" -- a.ts
check 'no git command of a round starts a program named in the clone' '[ "$run_rc" = 0 ] && [ "$(rc)" = 0 ] && [ ! -e "$marker" ] && [ "$(grep -cx -- "--no-ext-diff" "$T/ssh-decoded.log")" = 2 ] && [ "$(grep -cx -- "--no-textconv" "$T/ssh-decoded.log")" = 2 ] && [ "$(grep -cx -- "--ignore-submodules=all" "$T/ssh-decoded.log")" = 3 ]'
rm -f "$T/config-listing" "$T/agy-make-changes"

echo '# refused settings'
refused() { # expects the last run to be refused before any other git command
  [ "$(rc)" = 75 ] && ! grep -Eqx 'status|diff|add|commit' "$T/ssh-decoded.log"
}
both_refused() { # $1: clone name
  : > "$T/guard-count"; : > "$T/ssh-decoded.log"
  run run --name "$1" --model m --brief .lane/x.md
  refused || return 1
  : > "$T/ssh-decoded.log"
  run commit --name "$1" --message-file "$T/msg" -- a.ts
  refused
}
mkcontainer rf
echo 'edited' >> "$T/container/rf/a.ts"
why=''
for key in core.fsmonitor core.hooksPath core.sshCommand core.worktree diff.external \
  diff.x.textconv merge.x.driver filter.x.clean filter.x.smudge filter.a.b.process \
  include.path includeIf.gitdir:x.path includeIf.x.other extensions.worktreeConfig \
  extensions.partialClone gc.recentObjectsHook remote.o.promisor remote.o.vcs \
  remote.o.uploadpack protocol.allow protocol.ext.allow url.x.insteadOf pager.log \
  remote.o.partialCloneFilter remote.o.url hook.x.command hook.x.event commit.cleanup other.name; do
  printf 'core.bare\0%s\0' "$key" > "$T/config-listing"
  both_refused rf || why="$why $key"
done
printf 'CORE.FSMONITOR\0' > "$T/config-listing"
both_refused rf || why="$why upper-case"
rm -f "$T/config-listing"
git -C "$T/container/rf" config filter.lanetext.clean valuetext
both_refused rf || why="$why real-clone"
grep -q 'filter.<sub>.clean' "$T/e" || why="$why kind"
grep -Eq 'lanetext|valuetext' "$T/e" "$T/o" && why="$why value"
git -C "$T/container/rf" config --unset filter.lanetext.clean
printf '[core]\n\tfsmonitor = x\n' > "$T/extra-config"
git -C "$T/container/rf" config include.path "$T/extra-config"
both_refused rf || why="$why included"
grep -q 'core.fsmonitor' "$T/e" || why="$why included-kind"
git -C "$T/container/rf" config --unset include.path
[ -z "$why" ] || echo "not as expected:$why"
check 'run and commit refuse a clone that carries a helper setting' '[ -z "$why" ]'

why=''
touch "$T/config-fail"
both_refused rf || why="$why failed"
grep -q "could not read the clone's settings" "$T/e" || why="$why message"
rm -f "$T/config-fail"
touch "$T/shape-fail"
both_refused rf || why="$why shape"
rm -f "$T/shape-fail"
: > "$T/config-listing"
both_refused rf || why="$why empty"
awk 'BEGIN { for (i = 0; i < 70000; i++) printf "user.aaaaaaaaaa\n" }' | tr '\n' '\0' > "$T/config-listing"
both_refused rf || why="$why oversize"
rm -f "$T/config-listing"
[ -z "$why" ] || echo "not as expected:$why"
check 'run and commit refuse a clone whose settings cannot be read' '[ -z "$why" ]'

echo '# the git folder of a clone'
shape() { # $1: clone name, $2: expected reason; the clone is already arranged
  both_refused "$1" && grep -q "expected shape: $2\$" "$T/e" || why="$why $1"
}
fresh() { mkcontainer "$1"; echo 'edited' >> "$T/container/$1/a.ts"; }
outside="$T/outside"
echo ORIGINAL > "$outside"
why=''
fresh s1; ln -sf "$outside" "$T/container/s1/.git/COMMIT_EDITMSG"; shape s1 linked-entry
fresh s2; ln -sf "$outside" "$T/container/s2/.git/logs/HEAD"; shape s2 linked-entry
fresh s3; ln -f "$outside" "$T/container/s3/.git/logs/HEAD"; shape s3 linked-entry
fresh s4; mv "$T/container/s4/.git/refs" "$T/s4-refs"; ln -s "$T/s4-refs" "$T/container/s4/.git/refs"; shape s4 linked-entry
fresh s5; mkfifo "$T/container/s5/.git/ORIG_HEAD"; shape s5 linked-entry
[ "$(cat "$outside")" = ORIGINAL ] || why="$why outside-written"
[ -z "$why" ] || echo "not as expected:$why"
check 'run and commit refuse a git folder with linked or special entries' '[ -z "$why" ]'

why=''
fresh other
before=$(git -C "$T/container/other" rev-parse HEAD)
fresh r1; rm -rf "$T/container/r1/.git"; echo 'gitdir: ../other/.git' > "$T/container/r1/.git"; shape r1 git-folder
fresh r2; mv "$T/container/r2/.git" "$T/r2-git"; ln -s "$T/r2-git" "$T/container/r2/.git"; shape r2 git-folder
fresh r3; echo '../../other/.git' > "$T/container/r3/.git/commondir"; shape r3 unknown-entry
fresh r4; echo "$T/container/other/.git/objects" > "$T/container/r4/.git/objects/info/alternates"; shape r4 borrowed-objects
[ "$(git -C "$T/container/other" rev-parse HEAD)" = "$before" ] || why="$why other-moved"
[ -z "$why" ] || echo "not as expected:$why"
check 'run and commit use only the git folder of the named clone' '[ -z "$why" ]'

why=''
fresh g1; mkdir "$T/container/g1/src"; git init -q "$T/container/g1/src/n"; shape g1 nested-repository
fresh g2; git -C "$T/container/g2" update-index --add --cacheinfo "160000,$before,src/n"
git -C "$T/container/g2" -c commit.gpgsign=false commit -q -m link; shape g2 entry-mode
[ -z "$why" ] || echo "not as expected:$why"
check 'run and commit refuse a nested repository or a gitlink' '[ -z "$why" ]'

why=''
for miss in head:HEAD objects:objects refs:refs config:config; do
  part=${miss#*:}; miss=${miss%:*}
  fresh "m-$miss"; rm -rf "$T/container/m-$miss/.git/$part"
  # A repository at the folder above the clones must never be used instead.
  git init -q "$T/container"
  git -C "$T/container" -c commit.gpgsign=false commit -q --allow-empty -m above
  above=$(git -C "$T/container" rev-parse HEAD)
  shape "m-$miss" incomplete-git-folder
  [ "$(git -C "$T/container" rev-parse HEAD)" = "$above" ] || why="$why above-moved-$miss"
  rm -rf "$T/container/.git"
done
fresh pin; : > "$T/ssh-decoded.log"; : > "$T/guard-count"
run run --name pin --model m --brief .lane/x.md
run commit --name pin --message-file "$T/msg" -- a.ts
calls=$(grep -cx git "$T/ssh-decoded.log")
[ "$calls" -gt 5 ] || why="$why few-calls"
[ "$(grep -cx -- "--git-dir=$T/container/pin/.git" "$T/ssh-decoded.log")" = "$calls" ] || why="$why git-dir"
[ "$(grep -cx -- "--work-tree=$T/container/pin" "$T/ssh-decoded.log")" = "$calls" ] || why="$why work-tree"
[ -z "$why" ] || echo "not as expected:$why"
check 'every git command names the git folder and work tree of the clone' '[ -z "$why" ]'

# An index file written by hand, with one entry whose path leaves the clone.
craft_index() { # $1: clone name, $2: four mode bytes as printf escapes, $3: path
  len=${#3}
  {
    printf 'DIRC\000\000\000\002\000\000\000\001'
    head -c 24 /dev/zero
    printf "$2"
    head -c 31 /dev/zero
    printf '\001\000'
    printf "\\$(printf '%03o' "$len")"
    printf '%s' "$3"
    head -c "$((8 - (62 + len) % 8))" /dev/zero
    head -c 20 /dev/zero
  } > "$T/container/$1/.git/index"
}
why=''
git init -q "$T/away"
(
  cd "$T/away" || exit 1
  echo i > f
  git add f
  git -c commit.gpgsign=false commit -q -m i
)
git -C "$T/away" config filter.mark.clean "$T/mark"
git -C "$T/away" config core.fsmonitor "$T/mark"
echo 'f filter=mark' > "$T/away/.git/info/attributes"
touch -t 200001010000 "$T/away/f"
echo 'outside content' > "$T/outside-file"
blob=$(git hash-object "$T/outside-file")
rm -f "$marker"
for spec in 'x1|\000\000\340\001|src/../../../away' 'x2|\000\000\201\244|src/../../../outside-file'; do
  n=${spec%%|*}; rest=${spec#*|}
  fresh "$n"; mkdir "$T/container/$n/src"; echo s > "$T/container/$n/src/s"
  craft_index "$n" "${rest%%|*}" "${rest#*|}"
  git -C "$T/container/$n" ls-files --stage | grep -q '\.\./' || why="$why not-crafted-$n"
  : > "$T/guard-count"
  run run --name "$n" --model m --brief .lane/x.md
  craft_index "$n" "${rest%%|*}" "${rest#*|}"
  run commit --name "$n" --message-file "$T/msg" -- src
  [ "$(rc)" = 0 ] || why="$why commit-$n"
  [ "$(git -C "$T/container/$n" ls-tree -r --name-only HEAD | tr '\n' ' ')" = ".gitignore a.ts src/s " ] || why="$why tree-$n"
  git -C "$T/container/$n" cat-file -e "$blob" 2>/dev/null && why="$why read-$n"
done
[ ! -e "$marker" ] || why="$why ran"
[ -z "$why" ] || echo "not as expected:$why"
check 'run and commit build a new index from HEAD and never read the one in the clone' '[ -z "$why" ]'

why=''
fresh e1
h=0000000000000000000000000000000000000001
for spec in "160000 $h 0|a|entry-mode" "160001 $h 0|a|entry-mode" "040000 $h 0|a|entry-mode" \
  "100644 $h 0|../a|entry-path" "100644 $h 0|a/../../b|entry-path" "100644 $h 0|a/..|entry-path" \
  "100644 $h 0|/a|entry-path" "100644 $h 0|\"../a b\"|entry-path"; do
  meta=${spec%%|*}; rest=${spec#*|}
  printf '%s\t%s\n' "$meta" "${rest%|*}" > "$T/index-listing"
  shape e1 "${rest##*|}"
done
printf '100644 %s 0\t..a/b..\n100755 %s 0\tc\n120000 %s 0\td\n' "$h" "$h" "$h" > "$T/index-listing"
: > "$T/guard-count"
run commit --name e1 --message-file "$T/msg" -- a.ts
[ "$(rc)" = 0 ] || why="$why plain-entries"
rm -f "$T/index-listing"
[ -z "$why" ] || echo "not as expected:$why"
check 'run and commit accept only plain, executable and link entries with paths inside the clone' '[ -z "$why" ]'

fresh o1
echo 'staged by the lane' > "$T/container/o1/extra"
git -C "$T/container/o1" add extra
# A replace ref that swaps the tree of HEAD for an empty one.
git -C "$T/container/o1" replace "$(git -C "$T/container/o1" rev-parse 'HEAD^{tree}')" "$(git -C "$T/container/o1" mktree </dev/null)"
run commit --name o1 --message-file "$T/msg" -- a.ts
check 'commit records only the given paths on top of the real HEAD' '[ "$(rc)" = 0 ] && [ "$(git -C "$T/container/o1" --no-replace-objects diff --name-status HEAD~1 HEAD | tr "\t" " ")" = "M a.ts" ]'

fresh id1
git -C "$T/container/id1" config user.name 'name from the clone'
git -C "$T/container/id1" config user.email clone@example.invalid
(
  cd "$T/from" || exit 1
  env -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL \
    "$RUNSH" "$SCRIPT" commit --name id1 --message-file "$T/msg" -- a.ts > "$T/o" 2> "$T/e"
  echo $? > "$T/rc"
)
who=$(git -C "$T/container/id1" log -1 --format='%an,%ae,%cn,%ce')
check 'commit takes the identity from this machine, not from the clone' '[ "$(rc)" = 0 ] && [ "$who" = "t,t@example.invalid,t,t@example.invalid" ]'

# The clone that prepare itself makes must pass the checks.
run prepare --name fresh-round --branch feat/x --brief "$T/brief.md" --from "$T/from"
prep_rc=$(rc)
touch "$T/agy-make-changes"; : > "$T/guard-count"
run run --name fresh-round --model m --brief .lane/brief.md
run_rc=$(rc)
rm -f "$T/agy-make-changes"
run commit --name fresh-round --message-file "$T/msg" -- a.ts
check 'a prepared clone goes through run and commit' '[ "$prep_rc" = 0 ] && [ "$run_rc" = 0 ] && [ "$(rc)" = 0 ]'

echo '# fetch'
mkcontainer f2
git -C "$T/container/f2" checkout -q -b feat/y
echo 'lane work' >> "$T/container/f2/a.ts"
git -C "$T/container/f2" add .
git -C "$T/container/f2" -c commit.gpgsign=false commit -q -m 'lane work'
mkdir -p "$T/into"; git init -q "$T/into"
git -C "$T/into" config user.email t@example.invalid
git -C "$T/into" config user.name t
rm -f "$T/fetch-git-ssh-cmd"
run fetch --name f2 --branch feat/y --into "$T/into"
check 'fetch exits 0' '[ "$(rc)" = 0 ]'
check 'fetch sets GIT_SSH_COMMAND for git fetch' '[ "$(cat "$T/fetch-git-ssh-cmd" 2>/dev/null)" = "ssh -o BatchMode=yes" ]'
check 'fetch creates the forced -argon ref' 'git -C "$T/into" rev-parse --verify -q feat/y-argon >/dev/null'
check 'fetch prints the new ref commit' 'grep -q "lane work" "$T/o"'

echo '# quoting (a path with a single quote survives intact)'
rm -f "$T/guard-fail-on" "$T/agy-make-changes"; : > "$T/guard-count"; rm -f "$T/agyrun.log" "$T/ssh-decoded.log"
qbrief=".lane/ab'm.md"
run run --name n --model m --brief "$qbrief"
check 'a brief path with a single quote reaches the fake ssh as one intact argument' 'grep -Fqx "'"$qbrief"'" "$T/ssh-decoded.log"'
check 'agy-run received the quoted brief intact' 'grep -Fqx "'"$qbrief"'" "$T/agyrun.log"'

echo '# no owner values in the script'
check 'no @ in the script' '! grep -q "@" "$SCRIPT"'
check 'no IPv4 literal in the script' '! grep -Eq "[0-9]{1,3}(\.[0-9]{1,3}){3}" "$SCRIPT"'
check 'no /mnt/ in the script' '! grep -q "/mnt/" "$SCRIPT"'
check 'no /home/ in the script' '! grep -q "/home/" "$SCRIPT"'
check 'no /Users/ in the script' '! grep -q "/Users/" "$SCRIPT"'
check 'no .lan in the script' '! sed "s/\.lane//g" "$SCRIPT" | grep -Fq ".lan"'
check 'no .local in the script' '! grep -Fq ".local" "$SCRIPT"'
check 'no krakowski in the script' '! grep -Fq "krakowski" "$SCRIPT"'
check 'no solstice in the script' '! grep -Fq "solstice" "$SCRIPT"'
check 'no sol: in the script' '! grep -Fq "sol:" "$SCRIPT"'
check 'no agy-lanes in the script' '! grep -Fq "agy-lanes" "$SCRIPT"'

echo
echo "$(grep -o "check '" "$self" | wc -l | tr -d ' ') checks defined, $fails failed"
[ "$fails" = 0 ]
