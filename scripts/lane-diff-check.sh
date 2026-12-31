#!/bin/sh
# lane-diff-check — what an orchestrator runs over a lane's worktree BEFORE it commits or pushes what
# a model produced. Three questions, answered without printing a single matched value:
#   1. Did the lane touch a protected path? The rules live in ONE table,
#      scripts/lane-diff-check.protected, read here and mirrored by the TypeScript domain; a parity
#      test keeps them equal. Protected classes: github workflows, agent instruction/editor tool
#      files (CLAUDE.md, AGENTS.md, GEMINI.md, .mcp.json, .cursor/, .vscode/, …), yarn/npm/package
#      manifests and lockfiles at any depth, git attributes/modules, lane plumbing (.lane, .agents,
#      …), install trees and scripts/bin. A changed workflow runs on GitHub the moment it is pushed;
#      a changed agent or permission file changes what the next lane may do. The protected check runs
#      BEFORE the ignored-file keep-list, so .agents/node_modules/x or .claude/dist/x is still a
#      protected finding while ignored dependency/build output and the worktree's ignored .lane/ stay
#      out of the review. Committed, changed and untracked files are reviewed wherever they lie. Decision D3 (plan §3): an ignored .lane/ file is skipped because the brief lives
#      there in every worktree, but a .lane/ path that is tracked or committed in the diff is a
#      protected finding. Filter drivers in the shared .git/config other than lfs are reported as
#      git-config-filter and neutralised before the first diff, so the gate never runs a
#      lane-chosen filter.
#   2. Does any changed, untracked or reviewed ignored file contain something that looks like a
#      credential? Reported as file:line and the pattern's name only. The content is never printed.
#      The same scan reports a lint suppression the lane ADDED (eslint-disable, @ts-ignore,
#      @ts-expect-error) as `lint-suppression`. Rationale (2026-11-08): the gate's authority rests on rules
#      the lane cannot switch off, and one lane silenced `no-console` — which IS configured as an error — with
#      an inline `// eslint-disable-next-line no-console` to get debug output past the gate. It was caught only
#      because a failing test printed that output. With --base, a suppression the base file already had is
#      baseline-excused, so only a NEW one is a finding; the ten existing suppressions in the tree stay quiet.
#      Beside the worktree copy, the staged version and the version in each commit from the base to
#      HEAD are scanned where they differ from it; such a finding names "(staged)" or "(commit <id>)".
#      A lint suppression counts there only when it is staged or still in HEAD.
#      The protected check covers the net change against the base.
#      A file containing a NUL byte is still scanned, a file over 5 MiB is reported as
#      unscanned-large-file, and symlinks are resolved up to 40 hops without ever reading their
#      targets (reporting symlink-escape or symlink-unresolved; a link that stays inside the
#      worktree is still reported as symlink, since a review that reads files lexically cannot
#      see what it points at). Base-line allowance (KF-27): a matched line is excused only when
#      the exact same line occurs in the version of the same path at the base commit, at most as
#      many times as it occurs there; excused lines are reported as baseline-excused (line numbers
#      only) and are not findings. The allowance needs --base as a full commit sha (the tip the
#      orchestrator recorded at dispatch) that is an ancestor of HEAD: a ref name is lane-writable
#      in the shared clone, so with a ref name (or no --base) nothing is excused and one warning
#      line says so. Every object read for the allowance is re-hashed against the id its verified
#      parent names (commit, trees, blob); a mismatch, a read error, a path that is not a regular
#      file at the base, or a NUL byte excuses nothing.
#   Git config keys that name a helper git would run (core.fsmonitor, core.hooksPath,
#   diff.external, diff.<driver>.command|textconv, merge.<driver>.driver, credential helpers,
#   pager.<cmd>, url.<base>.insteadOf|pushInsteadOf, include.path, includeIf.<cond>.path, a
#   submodule.<name>.update that runs a command, …) in the repository's own (lane-writable) config
#   are reported as git-config-helper, with any subsection masked; the gate's own git calls already
#   neutralise the ones it could trigger, but the orchestrator's later git calls would not. Each
#   non-sample file in the clone's hooks directory is reported as git-hook (its name only).
#   3. (with --brief) Did the lane change files the brief never mentioned? A warning, unless --strict-brief.
#      A bare directory word in the brief (e.g. "packages") does not put the whole tree in scope.
#
#   lane-diff-check.sh <worktree> [--base <ref>] [--brief <file>] [--strict-brief]
#                      [--allow-protected <extended regex>] [--quiet]
#                      [--owned-paths <file> [--expected-artifacts <file>]] [--clone <path>]
# --owned-paths / --expected-artifacts name files with one literal entry per line (never globs).
# With --owned-paths, a reviewed path that is not under an owned entry (segment-safe, case-sensitive),
# not exactly an expected artifact and not a generated barrel of an owned path is reported as
# outside-owned-paths; an unreadable or malformed list (blank or whitespace-only line, carriage
# return, __proto__, constructor, prototype) refuses every reviewed path. Same semantics as the
# TypeScript domain's decodeOwnedList and normalizePrefix. Omitted: the rule is inactive.
# --clone names the clone that the worktree belongs to. A lane can write everything in its folder, so the folder
# cannot show whose git settings are read there; the clone can, when it lists the folder as a worktree and git uses
# that clone's git folder in it. Such a worktree is read with the settings of its clone. Every other folder, and
# every folder without --clone, is read as a repository of its own: nothing is fetched, and a repository checked out
# inside it refuses. This cannot see what a lane that may write the clone changed there.
# --base defaults to origin/main when it exists, else the working tree is compared with HEAD only.
# Pass the recorded base commit sha: only a sha enables the base-line allowance.
# Exit: 0 clean; 1 at least one finding; 2 usage or not a git worktree.
set -u
# Byte semantics everywhere (Fable review of L1): in a UTF-8 locale GNU grep treats a line with an
# invalid byte sequence as binary and suppresses it AND every later line, so one crafted file name
# would empty the review list and the gate would pass with 0 files.
LC_ALL=C; export LC_ALL; unset LANGUAGE 2>/dev/null || true

# The protected-path table is the single source for this script and the TypeScript domain
# (S2); see scripts/lane-diff-check.protected for the format. Every rule is matched
# case-insensitively (grep -i): macOS volumes are case-insensitive. Only package.json is
# exempted under a node_modules/ directory (dependency manifests); every other rule still
# applies under node_modules/, so node_modules/AGENTS.md, node_modules/x/.yarnrc and
# .agents/node_modules/x stay protected (L1b items 1-3, fix-1).

wt=''
base=''
brief=''
strict=0
allow=''
quiet=0
rules=''
clone=''
owned_file=''; owned_set=0; expected_file=''; expected_set=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --base) [ "$#" -ge 2 ] || { echo "lane-diff-check: --base needs a value" >&2; exit 2; }; base=$2; shift ;;
    --brief) [ "$#" -ge 2 ] || { echo "lane-diff-check: --brief needs a value" >&2; exit 2; }; brief=$2; shift ;;
    --strict-brief) strict=1 ;;
    --allow-protected) [ "$#" -ge 2 ] || { echo "lane-diff-check: --allow-protected needs a value" >&2; exit 2; }; allow=$2; shift ;;
    --quiet) quiet=1 ;;
    --owned-paths) [ "$#" -ge 2 ] || { echo "lane-diff-check: --owned-paths needs a value" >&2; exit 2; }; owned_file=$2; owned_set=1; shift ;;
    --expected-artifacts) [ "$#" -ge 2 ] || { echo "lane-diff-check: --expected-artifacts needs a value" >&2; exit 2; }; expected_file=$2; expected_set=1; shift ;;
    --clone) [ "$#" -ge 2 ] && [ -d "$2" ] || { echo "lane-diff-check: --clone needs the folder of a clone" >&2; exit 2; }; clone=$(CDPATH= cd -P -- "$2" && pwd -P) || exit 2; shift ;;
    --rules) [ "$#" -ge 2 ] || { echo "lane-diff-check: --rules needs a value" >&2; exit 2; }; rules=$2; shift ;;
    -h | --help) sed -n '2,25p' "$0"; exit 0 ;;
    -*) echo "lane-diff-check: unknown option $1" >&2; exit 2 ;;
    *) [ -z "$wt" ] || { echo "lane-diff-check: one worktree at a time" >&2; exit 2; }; wt=$1 ;;
  esac
  shift
done
if [ "$expected_set" = 1 ] && [ "$owned_set" = 0 ]; then
  echo "lane-diff-check: --expected-artifacts needs --owned-paths" >&2
  exit 2
fi
# List files are read after the cd into the worktree: make them absolute now.
case "$owned_file" in /*) ;; *) [ "$owned_set" = 0 ] || owned_file=$PWD/$owned_file ;; esac
case "$expected_file" in /*) ;; *) [ "$expected_set" = 0 ] || expected_file=$PWD/$expected_file ;; esac
self_dir=$(CDPATH= cd -P "$(dirname "$0")" 2>/dev/null && pwd) || exit 2
# --rules names the table explicitly: the trusted copy, when this script is piped (sh -s) or run
# from a trusted checkout against a lane worktree (Fable review of #149).
RULE_FILE=${rules:-$self_dir/lane-diff-check.protected}
[ -f "$RULE_FILE" ] || { echo "lane-diff-check: missing $RULE_FILE" >&2; exit 2; }

# The toolchain rules: exempt under dependency and build-output trees (mirrors BUILD_EXEMPT_PATTERNS in the TypeScript domain).
is_toolchain_rule() {
  case "$1" in
    'vitest\.config\.*' | 'vitest\.workspace\.*' | 'vitest\.timeout\.ts' | 'vitest\.workers\.ts' | 'vitest\.global-tmp\.ts' | 'eslint\.config\.*' | '\.eslintrc*' | 'tsconfig[^/]*\.json' | '\.env*' | '\.nvmrc' | '\.node-version' | 'lefthook\.yml' | 'jest\.config\.*' | 'playwright\.config\.*' | 'vite\.config\.*' | '\.architecture/layout\.yaml') return 0 ;;
    *) return 1 ;;
  esac
}
ROOT_CI=''; ANY_CI=''; NM_EXEMPT_CI=''; BUILD_EXEMPT_CI=''; ALLOW_CI=''
CR=$(printf '\r')
rules_n=0
while IFS='	' read -r pat any _ci; do
  case "$pat" in '' | \#*) continue ;; esac
  # Fail closed on a malformed row: a space instead of a tab, a missing or extra field, or a flag
  # that is not 0/1 must never silently weaken a rule (Fable review of #149).
  _ci=${_ci%"$CR"}
  case "$pat" in *[[:space:]]*) echo "lane-diff-check: malformed rule row in $RULE_FILE" >&2; exit 2 ;; esac
  case "$any:$_ci" in 0:1 | 1:1 | 0:0 | 1:0) ;; *) echo "lane-diff-check: malformed rule row in $RULE_FILE" >&2; exit 2 ;; esac
  case "$pat" in
    # An allow row names one exact file (never a directory or a prefix) that no rule reports.
    '!'*)
      body=${pat#!}
      # Only letters, digits, "_", "-", "/" and an escaped dot; root-only (any-depth 0); never a directory.
      printf '%s\n' "$body" | grep -Eq '^([A-Za-z0-9_/-]|\\\.)+$' && [ "$any" = 0 ] && case "$body" in */) false ;; *) true ;; esac ||
        { echo "lane-diff-check: malformed allow row in $RULE_FILE" >&2; exit 2; }
      [ "$any" = 1 ] && a="(^|/)$body\$" || a="^$body\$"
      ALLOW_CI="${ALLOW_CI:+$ALLOW_CI|}$a"
      continue
      ;;
  esac
  rules_n=$((rules_n + 1))
  case "$pat" in
    */) kind=dir; body=${pat%/} ;;
    *\*) kind=pre; body=${pat%\*} ;;
    *) kind=file; body=$pat ;;
  esac
  case "$kind" in
    dir)  [ "$any" = 1 ] && a="(^|/)$body(/|$)" || a="^$body(/|$)" ;;
    pre)  [ "$any" = 1 ] && a="(^|/)$body" || a="^$body" ;;
    file) [ "$any" = 1 ] && a="(^|/)$body\$" || a="^$body\$" ;;
  esac
  if [ "$pat" = 'package\.json' ]; then
    NM_EXEMPT_CI="${NM_EXEMPT_CI:+$NM_EXEMPT_CI|}$a"
  elif [ "$any" = 1 ] && is_toolchain_rule "$pat"; then
    BUILD_EXEMPT_CI="${BUILD_EXEMPT_CI:+$BUILD_EXEMPT_CI|}$a"
  elif [ "$any" = 1 ]; then
    ANY_CI="${ANY_CI:+$ANY_CI|}$a"
  else
    ROOT_CI="${ROOT_CI:+$ROOT_CI|}$a"
  fi
done < "$RULE_FILE"
# Fail closed on a table that loaded too few rules, or a pattern grep cannot compile (exit 2 from
# grep would otherwise read as "no match").
[ "$rules_n" -ge 40 ] || { echo "lane-diff-check: $RULE_FILE has $rules_n rules (expected at least 40)" >&2; exit 2; }
for re in "$ROOT_CI" "$ANY_CI" "$NM_EXEMPT_CI" "$BUILD_EXEMPT_CI" "$ALLOW_CI"; do
  [ -n "$re" ] || continue
  printf 'x\n' | grep -Eiq -- "$re"
  [ "$?" -ne 2 ] || { echo "lane-diff-check: a rule in $RULE_FILE is not a valid pattern" >&2; exit 2; }
done
[ -n "$wt" ] || { echo "usage: lane-diff-check.sh <worktree> [--base <ref>] [--brief <file>] [--strict-brief] [--allow-protected <regex>] [--quiet] [--rules <table>] [--owned-paths <file> [--expected-artifacts <file>]] [--clone <path>]" >&2; exit 2; }
[ -d "$wt" ] || { echo "lane-diff-check: $wt is not a directory" >&2; exit 2; }
# A lane can write refs/replace/* or a grafts file in the shared clone. Every git call below reads
# only the real objects, so neither the diff nor the base-line allowance can be redirected.
# A path that never exists: git then reads no grafts and prints no deprecation hint (an existing
# file, even /dev/null, makes every call warn).
GIT_NO_REPLACE_OBJECTS=1
GIT_GRAFT_FILE=/nonexistent/fleet-v2-lane-diff-check-no-grafts
export GIT_NO_REPLACE_OBJECTS GIT_GRAFT_FILE
cd "$wt" || exit 2
own_git() { env GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL=none git "$@"; }
top=$(own_git rev-parse --show-toplevel 2>/dev/null) || { echo "lane-diff-check: $wt is not a git worktree" >&2; exit 2; }
cd "$top" || exit 2
# The git folder $2 (--git-dir or --git-common-dir) that git uses in folder $1, without links.
git_folder() { (CDPATH= cd -- "$1" && d=$(own_git rev-parse "$2" 2>/dev/null) && [ -n "$d" ] && CDPATH= cd -P -- "$d" && pwd -P); }
# The clone lists this folder as a worktree, and git reads that clone's settings here.
is_worktree_of_clone() {
  [ -n "$clone" ] || return 1
  here=$(pwd -P) && shared=$(git_folder . --git-common-dir) && private=$(git_folder . --git-dir) || return 1
  [ "$shared" != "$private" ] && [ "$shared" = "$(git_folder "$clone" --git-common-dir)" ] || return 1
  listed=$(own_git -C "$clone" worktree list --porcelain 2>/dev/null) || return 1
  printf '%s\n' "$listed" | grep -Fxq -- "worktree $here"
}
OWN=0
if ! is_worktree_of_clone; then
  OWN=1
  GIT_NO_LAZY_FETCH=1
  GIT_ALLOW_PROTOCOL=none
  export GIT_NO_LAZY_FETCH GIT_ALLOW_PROTOCOL
  [ -z "$clone" ] || echo "lane-diff-check: --clone does not list this folder as its worktree; read as a repository of its own" >&2
  # Names only. Exit 1 of git config: no such key.
  partial=$(own_git config --includes --name-only --get-regexp '^(extensions\.partialclone|remote\..*\.(promisor|partialclonefilter))$' 2>/dev/null)
  [ "$?" -le 1 ] || { echo "lane-diff-check: the git config could not be read" >&2; exit 2; }
  [ -z "$partial" ] || echo "lane-diff-check: this is a partial clone and nothing is fetched here; a check that needs a missing object refuses. Fetch the objects first, or check a worktree of the clone with --clone" >&2
fi
if [ -n "$brief" ]; then
  [ -f "$brief" ] || { echo "lane-diff-check: no brief at $brief" >&2; exit 2; }
fi

if [ -z "$base" ]; then
  if git rev-parse --verify -q origin/main >/dev/null; then base=origin/main; fi
elif ! git rev-parse --verify -q "$base" >/dev/null; then
  echo "lane-diff-check: --base $base is not a ref here" >&2
  exit 2
fi

T=$(mktemp -d "${TMPDIR:-/tmp}/lane-diff-check.XXXXXX") || exit 2
trap 'rm -rf "$T"' EXIT

refuse() { echo "lane-diff-check: $1" >&2; exit 2; }
# grep into file $1 with the arguments that follow. No match is fine; any other failure refuses.
find_lines() {
  found=$1; shift
  grep "$@" > "$found" 2>/dev/null
  [ "$?" -le 1 ] || refuse "a search failed"
}
# File $1 holds no NUL byte; false also when it could not be read.
no_nul() { tr -cd '\000' < "$1" > "$T/nul" && [ ! -s "$T/nul" ]; }
# Print $1 as one line, each control character in it as a backslash and three octal digits.
shown() {
  case "$1" in *[[:cntrl:]]*) ;; *) printf '%s\n' "$1"; return ;; esac
  octets=$(printf '%s' "$1" | od -An -v -to1) && [ -n "$octets" ] || return 1
  printf '%s\n' "$octets" | awk '
    { for (i = 1; i <= NF; i++) {
        c = substr($i, 1, 1) * 64 + substr($i, 2, 1) * 8 + substr($i, 3, 1)
        if (c < 32 || c == 127) printf "\\%s", $i; else printf "%c", c
    } }
    END { print "" }'
}

# The files under review: committed since base, changed in the working tree or index, untracked (not
# ignored), and every ignored, untracked file outside the skip list below. Renames are split into
# delete + add so a protected source path is seen; names are taken NUL-delimited and unquoted so
# unusual names are scanned as the real file. Any collection failure fails closed (exit 2).
#
# Ignored dependency/build output is skipped from review AFTER the protected check; a committed,
# changed or untracked file is reviewed wherever it lies. The worktree's own
# ignored .lane/ directory is also skipped (the brief lives there in every worktree). Decision D3
# (plan §3): the brief's integrity is checked by digest at dispatch (lane L7a); an ignored .lane/
# file is skipped because the brief lives there in every worktree, but a .lane/ path that is tracked
# or committed in the diff is a protected finding (the protected check runs over the base list, so
# a tracked .lane/ is still caught).
DEP_BUILD_SKIP='(^|/)(node_modules|dist|\.next|\.turbo|\.output|coverage)/|^\.yarn/(cache/|install-state\.gz$)'
IGNORED_SKIP="$DEP_BUILD_SKIP|^\.lane(/|$)"
# The same pins as LaneDiffCheckAdapter's GIT_CONFIG_ARGS: a lane can write the shared .git/config,
# and the gate's own git calls must never run a lane-chosen fsmonitor, hook, external diff or
# filter (Fable review of L1). Any non-lfs filter driver found in the shared config is appended to
# FILTER_ARGS below, before the first diff, so the gate never runs a lane-chosen filter.
FILTER_ARGS=''
g() {
  git -c color.ui=never -c core.quotePath=false -c core.fsmonitor=false -c core.hooksPath=/dev/null \
    -c core.attributesFile=/dev/null -c diff.external= -c diff.noprefix=false \
    -c filter.lfs.clean= -c filter.lfs.smudge= -c filter.lfs.process= $FILTER_ARGS "$@"
}

# Filter drivers in the shared git config (including any file pulled in via include.path): read
# with the pinned g(), never a plain git. Collect every non-lfs clean/smudge/process driver (a
# lane can write .git/config); they are reported after collection and neutralised here for every
# git call that follows.
# Only the key NAMES are read, NUL-separated (`-z --name-only`): a key cannot contain a newline or
# NUL, so no lane-written value can end or forge the list (Grok re-review of L1b: a value line
# "EOF" ended the old heredoc early). A driver name outside [A-Za-z0-9_.-] cannot be neutralised
# safely, because FILTER_ARGS is word-split into git's argv, where a name with spaces would inject
# its own -c option. So the gate fails closed on it before running any diff.
g config -z --includes --name-only --get-regexp '^filter\..*\.(clean|smudge|process)$' 2>/dev/null > "$T/filter-raw"
[ "$?" -le 1 ] && tr '\0' '\n' < "$T/filter-raw" > "$T/filter-keys" || refuse "the git config could not be read"
FILTER_LIST=''
while IFS= read -r key; do
  [ -n "$key" ] || continue
  driver=${key#filter.}
  driver=${driver%.*}
  [ "$driver" != lfs ] || continue
  case "$driver" in
    '' | *[!A-Za-z0-9_.-]*)
      echo "git-config-filter-unsafe: a filter driver name in the git config cannot be neutralised; refusing to run git"
      echo "lane-diff-check: 0 file(s) reviewed, 1 finding(s), 0 warning(s)"
      exit 1
      ;;
  esac
  case "$FILTER_LIST" in *" $driver "*) ;; *) FILTER_LIST="$FILTER_LIST $driver " ;; esac
done < "$T/filter-keys"
for d in $FILTER_LIST; do
  FILTER_ARGS="$FILTER_ARGS -c filter.$d.clean= -c filter.$d.smudge= -c filter.$d.process= -c filter.$d.required=false"
done
# Helper keys in the repository's own config (local and worktree scope: what a lane can write),
# includes resolved. Names only, NUL-separated, so no value is ever read or printed. A subsection
# is masked in the report because it is lane-chosen text.
HELPER_KEYS='^core\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand)$|^diff\.external$|^diff\..+\.(command|textconv)$|^merge\..+\.driver$|^credential\.helper$|^credential\..+\.helper$|^gpg\.program$|^gpg\..+\.program$|^sequence\.editor$|^uploadpack\.packobjectshook$|^remote\..+\.(uploadpack|receivepack)$|^pager\..+$|^url\..+\.(insteadof|pushinsteadof)$|^include\.path$|^includeif\..+\.path$'
# The worktree scope is a file of its own only with the extension on and that file present; git
# refuses to list it otherwise. A listing that fails for any other reason refuses.
SCOPES=--local
own=$(g config --local --type=bool --get extensions.worktreeConfig 2>/dev/null)
[ "$?" -le 1 ] || refuse "the git config could not be read"
if [ "$own" = true ]; then
  own=$(g rev-parse --git-path config.worktree 2>/dev/null) && [ -n "$own" ] || refuse "the git config could not be read"
  if [ -e "$own" ] || [ -L "$own" ]; then SCOPES='--local --worktree'; fi
fi
for scope in $SCOPES; do
  g config -z "$scope" --includes --name-only --list 2>/dev/null || refuse "the git config could not be read"
done > "$T/config-raw"
tr '\0' '\n' < "$T/config-raw" > "$T/config-keys" || refuse "the git config could not be read"
# submodule.<name>.update runs a command only when its value starts with '!'. The value is tested
# here and never printed.
find_lines "$T/update-keys" -aEi -- '^submodule\..+\.update$' "$T/config-keys"
while IFS= read -r key; do
  for scope in $SCOPES; do
    v=$(g config "$scope" --includes --get "$key" 2>/dev/null)
    [ "$?" -le 1 ] || refuse "the git config could not be read"
    case "$v" in '!'*) printf '%s\n' "$key"; break ;; esac
  done
done < "$T/update-keys" > "$T/command-updates"
find_lines "$T/helper-raw" -aEi -- "$HELPER_KEYS" "$T/config-keys"
cat "$T/command-updates" >> "$T/helper-raw" || refuse "the git config could not be read"
while IFS= read -r key; do
  case "$key" in
    # pager.<cmd>: the command name is lane-chosen text, so it is masked too.
    [Pp][Aa][Gg][Ee][Rr].*) printf 'pager.<cmd>\n' ;;
    *.*.*) printf '%s.<sub>.%s\n' "${key%%.*}" "${key##*.}" ;;
    *) printf '%s\n' "$key" ;;
  esac
done < "$T/helper-raw" > "$T/helper-masked"
tr 'A-Z' 'a-z' < "$T/helper-masked" > "$T/helper-lower" && sort -u "$T/helper-lower" > "$T/helper-keys" ||
  refuse "the git config could not be read"
# Hooks in the clone's hooks directory: the gate's own calls pin core.hooksPath=/dev/null, but the
# orchestrator's later git commit or push would run them. Names only.
hooks_dir=$(g rev-parse --git-common-dir 2>/dev/null) || refuse "could not list the hooks"
hooks_dir=$hooks_dir/hooks
: > "$T/hooks"
# A folder that cannot be listed or entered, or a link that leads nowhere readable, may hold hooks.
if [ -L "$hooks_dir" ] && [ ! -e "$hooks_dir" ]; then refuse "could not list the hooks"; fi
if [ -d "$hooks_dir" ]; then
  [ -r "$hooks_dir" ] && [ -x "$hooks_dir" ] || refuse "could not list the hooks"
  for h in "$hooks_dir"/* "$hooks_dir"/.[!.]*; do
    [ -e "$h" ] || [ -L "$h" ] || continue
    case "$h" in *.sample) continue ;; esac
    shown "${h##*/}" >> "$T/hooks" || refuse "could not list the hooks"
  done
fi

# The base-line allowance trusts only a base given as a full commit sha (40 or 64 lowercase hex)
# that names a commit and is an ancestor of HEAD, and compares against the file AT that commit
# (never a merge-base: a lane could rebase onto an older ancestor whose file still held a line
# since removed). A ref name, a missing --base, an unborn HEAD or a base that is not an ancestor
# leaves TRUSTED_BASE empty, and then nothing is excused (KF-27a, Fable review A1/A3).
# The file LIST above still comes from the shared object store; the orchestrator's own review
# reads the diff from its local clone, not from the lane host's.
TRUSTED_BASE=''
HASH_BYTES=0
case "$base" in
  *[!0-9a-f]*) ;;
  ????????????????????????????????????????) HASH_BYTES=20 ;;
  ????????????????????????????????????????????????????????????????) HASH_BYTES=32 ;;
esac
if [ "$HASH_BYTES" = 0 ]; then
  echo 'lane-diff-check: base is not a commit sha; no base-line allowance' >&2
elif [ "$(g cat-file -t "$base" 2>/dev/null)" = commit ] &&
     git rev-parse --verify -q HEAD >/dev/null &&
     g merge-base --is-ancestor "$base" HEAD 2>/dev/null; then
  TRUSTED_BASE=$base
else
  echo 'lane-diff-check: base is not an ancestor commit of HEAD; no base-line allowance' >&2
fi

# Lowercase hex of stdin's bytes, no separators.
hex_of() { od -An -v -tx1 | tr -d ' \n'; }

# Read object $1 of type $2 into file $3 and re-hash the bytes: 0 only when they hash to $1. Git
# checks object hashes on transfer and fsck, not on cat-file, so a lane that can write the shared
# object store (a loose file, alternates) could otherwise serve forged bytes (Fable review A2).
verified_object() {
  g cat-file "$2" "$1" > "$3" 2>/dev/null || return 1
  [ "$(g hash-object --no-filters -t "$2" --stdin < "$3" 2>/dev/null)" = "$1" ]
}

# Write the verified blob of path $1 at TRUSTED_BASE to $T/base-blob: commit -> each tree -> blob,
# every object re-hashed, entries parsed from the verified tree bytes themselves (no second read).
# Fails (1) on any mismatch, a missing entry, or a final entry that is not a regular file.
verified_base_blob() {
  [ -n "$TRUSTED_BASE" ] || return 1
  verified_object "$TRUSTED_BASE" commit "$T/vb-obj" || return 1
  id=$(sed -n '1s/^tree \([0-9a-f]*\)$/\1/p' "$T/vb-obj")
  [ -n "$id" ] || return 1
  rest=$1
  while :; do
    case "$rest" in
      */*) comp=${rest%%/*}; rest=${rest#*/}; last=0 ;;
      *) comp=$rest; last=1 ;;
    esac
    [ -n "$comp" ] || return 1
    verified_object "$id" tree "$T/vb-obj" || return 1
    want=$(printf '%s' "$comp" | hex_of)
    entry=$(hex_of < "$T/vb-obj" | awk -v want="$want" -v hl="$HASH_BYTES" '{
      n = length($0) / 2; i = 0
      while (i < n) {
        mode = ""; while (i < n && substr($0, 2 * i + 1, 2) != "20") { mode = mode substr($0, 2 * i + 1, 2); i++ }
        i++
        name = ""; while (i < n && substr($0, 2 * i + 1, 2) != "00") { name = name substr($0, 2 * i + 1, 2); i++ }
        i++
        id = substr($0, 2 * i + 1, 2 * hl); i += hl
        if (name == want) { print mode, id; exit }
      }
    }')
    [ -n "$entry" ] || return 1
    mode=${entry%% *}
    id=${entry#* }
    if [ "$last" = 1 ]; then
      # 100644 or 100755: a regular file. A tree, symlink or submodule excuses nothing.
      case "$mode" in 313030363434 | 313030373535) ;; *) return 1 ;; esac
      verified_object "$id" blob "$T/base-blob" || return 1
      return 0
    fi
    [ "$mode" = 3430303030 ] || return 1
  done
}

# HEAD is a commit. False when HEAD names a branch that does not exist yet; anything else is a
# failed lookup and refuses.
has_head() {
  git rev-parse --verify -q HEAD >/dev/null && return 0
  branch=$(g symbolic-ref -q HEAD) || refuse "could not read HEAD"
  g show-ref --verify --quiet "$branch"
  [ "$?" = 1 ] || refuse "could not read HEAD"
  return 1
}
# A repository checked out inside would be read with that one's settings, so it is not entered and leaves
# this check without an answer.
INNER=''
if [ "$OWN" = 1 ]; then
  INNER=--ignore-submodules=dirty
  g ls-files -s -z > "$T/entries" || refuse "could not list changed files"
  tr '\n\0' '\001\n' < "$T/entries" > "$T/entry-lines" &&
    sed -n "s/^160000 [^$(printf '\t')]*$(printf '\t')//p" "$T/entry-lines" > "$T/inner" || refuse "could not list changed files"
  while IFS= read -r p; do
    case "$p" in *"$(printf '\001')"*) refuse "a changed file name contains a newline; refusing" ;; esac
    if [ -e "$p/.git" ] || [ -L "$p/.git" ]; then refuse "a repository is checked out inside this one; for a worktree, name its clone with --clone"; fi
  done < "$T/inner"
fi
collect() {
  if has_head; then
    if [ -n "$base" ]; then
      g diff --no-renames --name-only -z "$base...HEAD" 2>/dev/null || g diff --no-renames --name-only -z "$base" HEAD || return 1
    fi
    g diff --no-renames --name-only -z $INNER HEAD || return 1
  else
    # Unborn HEAD: everything staged is new.
    g diff --cached --no-renames --name-only -z || return 1
  fi
  g ls-files --others --exclude-standard -z || return 1
  if ! g ls-files --others --ignored --exclude-standard -z > "$T/ignored0"; then
    return 1
  fi
}
collect > "$T/files-base0" || { echo "lane-diff-check: could not list changed files" >&2; exit 2; }
# A file name containing a newline cannot be reviewed line by line: refuse.
for list in files-base0 ignored0; do
  tr -cd '\n' < "$T/$list" > "$T/breaks" || refuse "could not list changed files"
  [ ! -s "$T/breaks" ] || refuse "a changed file name contains a newline; refusing"
  tr '\0' '\n' < "$T/$list" > "$T/$list-lines" || refuse "could not list changed files"
done
find_lines "$T/changed" -av '^$' "$T/files-base0-lines"
find_lines "$T/ignored" -av '^$' "$T/ignored0-lines"
# The changed paths and the ignored paths that do not match $1, sorted, in file $2.
with_ignored() {
  find_lines "$T/ignored-kept" -avE "$1" "$T/ignored"
  cat "$T/changed" "$T/ignored-kept" > "$T/unsorted" && sort -u "$T/unsorted" > "$2" ||
    refuse "could not list changed files"
}

# The protected check runs over every reviewed candidate BEFORE the ignored-file keep-list
# (L1b item 3): committed/changed/untracked paths plus all ignored files except the worktree's own
# ignored .lane/ (the brief lives there in every worktree). The dependency/build keep-list is
# applied only to the ignored files of the secret- and brief-scan list below, so .agents/node_modules/x or
# .claude/dist/x is still a protected finding while ignored node_modules/dist output is not scanned.
with_ignored '^\.lane(/|$)' "$T/protected-candidates"

# The secret- and brief-scan list: every committed, changed and untracked path, plus the ignored
# files outside the keep-list. The keep-list is matched against ignored files only.
with_ignored "$IGNORED_SKIP" "$T/files"

say() { [ "$quiet" = 1 ] || shown "$*"; }
findings=0
warnings=0

# Each protected rule runs once over the whole candidate list (speed plan S2): a worktree holds tens
# of thousands of ignored dependency files, and a few grep processes per path took minutes. grep -n
# prints each matching candidate's line number (-a: a path with odd bytes is still matched as text,
# never reported as "binary"); a grep error (exit 2) fails closed. The hits are then reported in the
# candidates' own order, exactly as the per-path loop did.
rule_lines() { # $1: an extended regex; prints the line numbers of the matching candidates
  grep -aEin -- "$1" "$T/protected-candidates" > "$T/rule-matches"
  rc=$?
  [ "$rc" -le 1 ] || { echo "lane-diff-check: a protected rule could not be applied" >&2; exit 2; }
}
: > "$T/protected-hit-lines"
if [ -n "$ROOT_CI" ]; then rule_lines "$ROOT_CI"; cut -d: -f1 "$T/rule-matches" >> "$T/protected-hit-lines" || { echo "lane-diff-check: the protected hits could not be merged" >&2; exit 2; }; fi
if [ -n "$ANY_CI" ]; then rule_lines "$ANY_CI"; cut -d: -f1 "$T/rule-matches" >> "$T/protected-hit-lines" || { echo "lane-diff-check: the protected hits could not be merged" >&2; exit 2; }; fi
if [ -n "$NM_EXEMPT_CI" ]; then
  # The package-manifest rule is exempt under node_modules/: drop matches whose path is there.
  rule_lines "$NM_EXEMPT_CI"
  grep -aEiv '^[0-9]+:(.*/)?node_modules/' "$T/rule-matches" > "$T/rule-kept"
  rc=$?
  [ "$rc" -le 1 ] || { echo "lane-diff-check: a protected rule could not be applied" >&2; exit 2; }
  cut -d: -f1 "$T/rule-kept" >> "$T/protected-hit-lines" || { echo "lane-diff-check: the protected hits could not be merged" >&2; exit 2; }
fi
if [ -n "$BUILD_EXEMPT_CI" ]; then
  # The toolchain rules are exempt under dependency and build-output trees: drop matches there.
  rule_lines "$BUILD_EXEMPT_CI"
  grep -aEiv '^[0-9]+:(.*/)?(node_modules|dist|\.next|\.nitro|\.turbo|\.output|coverage)/' "$T/rule-matches" > "$T/rule-kept"
  rc=$?
  [ "$rc" -le 1 ] || { echo "lane-diff-check: a protected rule could not be applied" >&2; exit 2; }
  cut -d: -f1 "$T/rule-kept" >> "$T/protected-hit-lines" || { echo "lane-diff-check: the protected hits could not be merged" >&2; exit 2; }
fi
sort -un "$T/protected-hit-lines" > "$T/protected-hit-nums" || { echo "lane-diff-check: the protected hits could not be merged" >&2; exit 2; }
# FILENAME, not NR == FNR: with no hits the first file is empty and NR == FNR would stay true.
awk 'FILENAME == ARGV[1] { hit[$1] = 1; next } (FNR in hit)' "$T/protected-hit-nums" "$T/protected-candidates" > "$T/protected-hits" || { echo "lane-diff-check: the protected hits could not be merged" >&2; exit 2; }
if [ -n "$ALLOW_CI" ]; then
  # Allow rows (exact files) are never reported as protected.
  grep -aEiv -- "$ALLOW_CI" "$T/protected-hits" > "$T/protected-kept"
  rc=$?
  [ "$rc" -le 1 ] || { echo "lane-diff-check: a protected rule could not be applied" >&2; exit 2; }
  mv "$T/protected-kept" "$T/protected-hits" || { echo "lane-diff-check: the protected hits could not be merged" >&2; exit 2; }
fi
while IFS= read -r f; do
  if [ -n "$allow" ] && printf '%s\n' "$f" | grep -Eq "$allow"; then
    say "allowed-protected: $f"
    continue
  fi
  say "protected: $f"
  findings=$((findings + 1))
done < "$T/protected-hits"

# Report non-lfs filter drivers found in the shared git config; their neutralisation was applied to
# every git call above, before any diff ran them.
for d in $FILTER_LIST; do
  say "git-config-filter: $d"
  findings=$((findings + 1))
done
while IFS= read -r k; do
  [ -n "$k" ] || continue
  say "git-config-helper: $k"
  findings=$((findings + 1))
done < "$T/helper-keys"
while IFS= read -r h; do
  [ -n "$h" ] || continue
  say "git-hook: $h"
  findings=$((findings + 1))
done < "$T/hooks"

# name|extended regex. Names are what the report prints; the matched text never is.
cat > "$T/patterns" <<'PAT'
aws-access-key|AKIA[0-9A-Z]{16}
github-token|gh[pousr]_[A-Za-z0-9]{20,}
github-fine-grained-token|github_pat_[A-Za-z0-9_]{20,}
private-key-block|BEGIN [A-Z ]*PRIVATE KEY
google-oauth-access-token|ya29\.[A-Za-z0-9_-]{20,}
google-api-key|AIza[0-9A-Za-z_-]{30,}
openai-style-key|sk-[A-Za-z0-9_-]{20,}
openrouter-key|sk-or-v1-[0-9a-f]{20,}
slack-token|xox[abpr]-[A-Za-z0-9-]{10,}
jwt|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}
ssh-public-key-material|ssh-(rsa|ed25519|dss|ecdsa) AAAA[A-Za-z0-9+/]{20,}
opencode-server-password|OPENCODE_SERVER_PASSWORD[[:space:]]*=[[:space:]]*[^[:space:]]+
agy-oauth-file|antigravity-oauth-token
home-credential-path|/home/[a-z]+/\.(ssh|config/gh|gemini|aws|docker/config\.json)
password-assignment|[Pp]assword[[:space:]]*[:=][[:space:]]*["'][^"']{6,}["']
token-assignment|[Tt]oken[[:space:]]*[:=][[:space:]]*["'][A-Za-z0-9_./+=-]{16,}["']
basic-auth-url|https?://[^/:@[:space:]]+:[^/@[:space:]]{6,}@
lint-suppression|eslint-disable|eslint[[:space:]]+[@a-zA-Z0-9_./-]+[[:space:]]*:[[:space:]]*(off|0|"off"|'off'|\["off"\]|\['off'\])|@ts-(ignore|expect-error|nocheck)
PAT
# "$1" and "$2" hold the same number of lines; false also when a count could not be taken.
same_count() {
  count=$(wc -l < "$1" | tr -d ' ')
  [ -n "$count" ] && [ "$count" = "$(wc -l < "$2" | tr -d ' ')" ]
}
[ -s "$T/patterns" ] && sed 's/^[^|]*|//' "$T/patterns" > "$T/regexes" && same_count "$T/patterns" "$T/regexes" ||
  { echo "lane-diff-check: the patterns could not be read" >&2; exit 2; }

# Resolve symbolic link $1 up to 40 hops against the physical worktree root $2.
# Returns 0 = symlink-escape (leaves worktree), 1 = inside worktree, 2 = symlink-unresolved.
symlink_leaves_worktree() {
  root=$(CDPATH= cd -P "$2" 2>/dev/null && pwd -P) || return 2
  case "$1" in
    /*) cur=$1 ;;
    *) cur=./$1 ;;
  esac
  hops=0
  while [ -L "$cur" ]; do
    hops=$((hops + 1))
    [ "$hops" -le 40 ] || return 2
    link=$(readlink "$cur" 2>/dev/null) || return 2
    [ -n "$link" ] || return 2
    case "$link" in
      /*) cur=$link ;;
      *)
        d=$(CDPATH= cd -P "$(dirname "$cur")" 2>/dev/null && pwd -P) || return 2
        cur=${d%/}/$link
        ;;
    esac
    while [ "$cur" != / ] && [ "${cur%/}" != "$cur" ]; do
      cur=${cur%/}
    done
    case "$cur" in
      / | */. | */..)
        cur=$(CDPATH= cd -P "$cur" 2>/dev/null && pwd -P) || return 2
        ;;
      *)
        d=$(CDPATH= cd -P "$(dirname "$cur")" 2>/dev/null && pwd -P) || return 2
        cur=${d%/}/$(basename "$cur")
        ;;
    esac
  done
  case "$cur" in
    "$root" | "$root"/*)
      [ -e "$cur" ] || return 2
      return 1
      ;;
    *) return 0 ;;
  esac
}

# The worktree root, physically: a path whose directory resolves elsewhere is read nowhere.
top_phys=$(CDPATH= cd -P "$top" 2>/dev/null && pwd -P) || exit 2
# The file list is read from descriptor 3 and the pattern list from descriptor 4, so no command in
# the loop can take names or patterns from them. The names visited are counted against the list.
no_versions() { echo "lane-diff-check: could not read the staged or committed versions" >&2; exit 2; }
: > "$T/known"
: > "$T/scanned"
scan_list() { # $1: worktree (paths) or versions ("<blob id> <where> <path>"); $2: the list
listed=$(wc -l < "$2" | tr -d ' ')
visited=0
version=''; where=''
while IFS= read -r f <&3; do
  visited=$((visited + 1))
  if [ "$1" = versions ]; then
    version=${f%% *}; f=${f#* }; where=${f%% *}; f=${f#* }
    case "$where" in commit:*) label="$f (commit ${where#commit:})" ;; *) label="$f ($where)" ;; esac
    g cat-file blob "$version" > "$T/blob" || no_versions
    scan_target="$T/blob"
  elif [ -L "$f" ]; then
    symlink_leaves_worktree "$f" "$top"
    rc=$?
    if [ "$rc" = 0 ]; then
      say "symlink-escape: $f"
      findings=$((findings + 1))
    elif [ "$rc" = 2 ]; then
      say "symlink-unresolved: $f"
      findings=$((findings + 1))
    else
      say "symlink: $f"
      findings=$((findings + 1))
    fi
    continue
  fi
  # A directory symlink ABOVE the path: the leaf is a plain file, but its physical directory lies
  # outside the worktree, so reading it would read outside (Grok re-review of L1). Never read it.
  # Not in the worktree: a real deletion is fine, but a path that exists in HEAD was committed and
  # then removed or hidden from the worktree, so its committed content is what gets pushed: scan
  # that blob (Fable review of L1). Never read through a missing parent.
  if [ -n "$version" ]; then
    :
  elif [ ! -e "$f" ]; then
    if g cat-file -e "HEAD:$f" 2>/dev/null; then
      g cat-file blob "HEAD:$f" > "$T/blob" 2>/dev/null || { say "unreadable: $f"; findings=$((findings + 1)); continue; }
      scan_target="$T/blob"; label="$f (committed)"
      printf '%s %s\n' "$(g rev-parse -q --verify "HEAD:$f")" "$f" >> "$T/known"
    else
      continue
    fi
  else
    d=$(CDPATH= cd -P "$(dirname "./$f")" 2>/dev/null && pwd -P) || { say "unreadable: $f"; findings=$((findings + 1)); continue; }
    case "$d" in
      "$top_phys"|"$top_phys"/*) ;;
      *) say "symlink-escape: $f"; findings=$((findings + 1)); continue ;;
    esac
    [ -f "$f" ] || continue
    [ -r "$f" ] || { say "unreadable: $f"; findings=$((findings + 1)); continue; }
    # With ./ in front, no tool can read the name as an option, standard input or an assignment.
    scan_target="./$f"; label="$f"
    printf '%s\n' "$f" >> "$T/scanned"
  fi
  sz=$(wc -c < "$scan_target" 2>/dev/null | tr -d '[:space:]')
  if [ -z "$sz" ] || [ "$sz" -gt 5242880 ]; then
    say "unscanned-large-file: $label"
    findings=$((findings + 1))
    continue
  fi
  # Every matched line number, once, across all patterns; then decide which of them the base
  # already had (KF-27). Only line numbers ever leave grep or awk, never a line's text.
  : > "$T/hits"
  while IFS='|' read -r name re <&4; do
    [ -n "$name" ] || continue
    # The lint-suppression pattern must not flag its own definition or tests: these files
    # contain the strings they match, so a match in them is a definition, not a suppression.
    # Exemption applies to lint-suppression ONLY; those files stay fully subject to secret-pattern.
    case "$name" in
      lint-suppression)
        case "$f" in
          # Exact names, never a wildcard: `tests/lane-diff-check*.test.sh` would let a lane
        # NAME a new file into the exemption and hide a suppression in it.
        scripts/lane-diff-check.sh | scripts/lane-diff-check.protected | \
        tests/lane-diff-check.test.sh | tests/lane-diff-check-lint-suppression.test.sh) continue ;;
        esac
        # In a commit it counts only while HEAD still holds that version.
        case "$where" in
          commit:*)
            held=$(GIT_LITERAL_PATHSPECS=1 g ls-tree HEAD -- "$f" 2>/dev/null) || no_versions
            held=${held%%	*}
            [ "${held##* }" = "$version" ] || continue
            ;;
        esac
        ;;
    esac
    # -a keeps a NUL-containing file scannable instead of skipping it as binary
    # (shell minor 10).
    # The AWS documentation's example access key id, standing alone (a token boundary on both sides:
    # not alphanumeric and not _), is not a credential: for the aws-access-key row ONLY it is blanked
    # (line for line, so numbers hold) before the scan. Every other row scans the unmodified file.
    # The TypeScript twin carries the same exemption.
    # Each stage is checked: a search that fails must not read as "no match".
    search=$scan_target
    if [ "$name" = aws-access-key ]; then
      sed -E -e 's/(^|[^A-Za-z0-9_])AKIAIOSFODNN7EXAMPLE([^A-Za-z0-9_]|$)/\1 \2/g' \
          -e 's/(^|[^A-Za-z0-9_])AKIAIOSFODNN7EXAMPLE([^A-Za-z0-9_]|$)/\1 \2/g' -- "$scan_target" > "$T/blanked" 2>/dev/null ||
        refuse "a file could not be scanned"
      search=$T/blanked
    fi
    find_lines "$T/matches" -naE -e "$re" -- "$search"
    [ -s "$T/matches" ] || continue
    cut -d: -f1 "$T/matches" > "$T/numbers" && sed "s/\$/ $name/" "$T/numbers" >> "$T/hits" ||
      refuse "a file could not be scanned"
  done 4< "$T/patterns"
  [ -s "$T/hits" ] || continue
  : > "$T/excused"
  # Some awks cut a line at a NUL byte, so two different lines could compare equal: a NUL on
  # either side excuses nothing.
  if verified_base_blob "$f" &&
     no_nul "$T/base-blob" && no_nul "$scan_target"; then
    cut -d' ' -f1 "$T/hits" | sort -un > "$T/hit-lines"
    # Excuse a hit line when the base holds the same exact line, consuming one base occurrence per
    # excused line (in line order), so a duplicated fixture line beyond the base count still fails.
    awk -v hitfile="$T/hit-lines" -v basefile="$T/base-blob" '
      BEGIN {
        while ((getline l < basefile) > 0) cnt[l]++
        while ((getline n < hitfile) > 0) hit[n + 0] = 1
      }
      (NR in hit) { if (cnt[$0] > 0) { cnt[$0]--; print NR } }
    ' "$scan_target" > "$T/excused" 2>/dev/null || : > "$T/excused"
  fi
  while IFS='|' read -r name re <&4; do
    [ -n "$name" ] || continue
    awk -v n="$name" '$2 == n { print $1 }' "$T/hits" > "$T/numbers" || refuse "a file could not be scanned"
    [ -s "$T/numbers" ] || continue
    find_lines "$T/lines" -vxFf "$T/excused" "$T/numbers"
    find_lines "$T/gone" -xFf "$T/excused" "$T/numbers"
    lines=$(paste -s -d , "$T/lines") && gone=$(paste -s -d , "$T/gone") || refuse "a file could not be scanned"
    [ -z "$gone" ] || say "baseline-excused: $label:$gone ($name)"
    [ -n "$lines" ] || continue
    # The kind is named from the pattern, not from the scan it shares: a lint suppression is not a secret,
    # and a misleading label is how a real finding gets ignored.
    case $name in
      lint-suppression) say "lint-suppression: $label:$lines (a suppression this lane added; the gate cannot enforce a rule the lane switches off)" ;;
      *) say "secret-pattern: $label:$lines ($name)" ;;
    esac
    findings=$((findings + 1))
  done 4< "$T/patterns"
done 3< "$2"
if [ "$visited" != "$listed" ]; then
  say "unscanned-files: $visited of $listed"
  findings=$((findings + 1))
fi
}
scan_list worktree "$T/files"

# The other versions: staged, and in each commit from the base to HEAD. Git prints the changed
# entries with their blob ids; a version scanned above, by path and id, is left out. Each tool
# writes to a file and is checked on its own, and the lists must keep their length: any failure
# refuses.
# Raw diff records in $1 become lines "<blob id> <where> <path>" in $T/all-versions; $2 is the
# place until a commit id comes. A merge prints one colon, mode and id per parent, and the result
# last. Deletions and submodules hold no blob.
raw_versions() {
  tr -cd '\n' < "$1" > "$T/breaks" || no_versions
  if [ -s "$T/breaks" ]; then
    echo "lane-diff-check: a changed file name contains a newline; refusing" >&2
    exit 2
  fi
  tr '\0' '\n' < "$1" > "$T/records" || no_versions
  awk -v place="$2" '
    named { if (id !~ /^0+$/ && mode != "160000") print id, place, $0; named = 0; next }
    /^:/ {
      split($0, part, " ")
      parents = 0; while (substr($0, parents + 1, 1) == ":") parents++
      mode = part[parents + 1]; id = part[2 * parents + 2]; named = 1; next
    }
    { place = "commit:" substr($0, 1, 12) }
    END { exit named }' "$T/records" >> "$T/all-versions" || no_versions
}
: > "$T/raw-commits"
: > "$T/all-versions"
if has_head; then
  against=HEAD
  if [ -n "$base" ]; then
    g rev-list "$base..HEAD" -- > "$T/commits" || no_versions
    g diff-tree --stdin --root -c -r --raw --no-renames --no-abbrev -z < "$T/commits" > "$T/raw-commits" || no_versions
  fi
else
  against=$(g hash-object -t tree /dev/null) || no_versions
fi
g diff-index --cached --raw --no-renames --no-abbrev -z "$against" > "$T/raw-staged" || no_versions
raw_versions "$T/raw-staged" staged
raw_versions "$T/raw-commits" ''
# Git drops a carriage return at the end of a name it reads, so such a file is scanned twice instead.
grep -av "$CR\$" "$T/scanned" > "$T/hashable"
[ "$?" -le 1 ] || no_versions
sed 's|^|./|' "$T/hashable" > "$T/hash-names" || no_versions
g hash-object --no-filters --stdin-paths < "$T/hash-names" > "$T/hashes" || no_versions
same_count "$T/hashes" "$T/hashable" || no_versions
paste -d ' ' "$T/hashes" "$T/hashable" >> "$T/known" || no_versions
# Every line is either kept or known already.
: > "$T/repeated"
awk -v repeated="$T/repeated" '
  FILENAME == ARGV[1] { seen[$0] = 1; next }
  { key = $1 " " substr($0, length($1) + length($2) + 3) }
  key in seen { print > repeated; next }
  { seen[key] = 1; print }
' "$T/known" "$T/all-versions" > "$T/versions" || no_versions
cat "$T/versions" "$T/repeated" > "$T/sorted-out" || no_versions
same_count "$T/sorted-out" "$T/all-versions" || no_versions
cut -d ' ' -f 1 "$T/versions" > "$T/version-ids" || no_versions
g cat-file --batch-check='%(objecttype) %(objectsize)' < "$T/version-ids" > "$T/version-sizes" || no_versions
same_count "$T/version-sizes" "$T/versions" || no_versions
grep -v '^blob [0-9][0-9]*$' "$T/version-sizes" > /dev/null
[ "$?" = 1 ] || no_versions
paste -d ' ' "$T/version-sizes" "$T/versions" > "$T/sized" || no_versions
same_count "$T/sized" "$T/versions" || no_versions
# All versions of a normal size are read and searched at once; one by one only after a match.
awk '$2 <= 5242880 { print $3 }' "$T/sized" > "$T/normal-ids" || no_versions
sort -u "$T/normal-ids" > "$T/version-ids" || no_versions
g cat-file --batch < "$T/version-ids" > "$T/version-text" || no_versions
grep -aqE -f "$T/regexes" "$T/version-text"
case "$?" in
  0) ;;
  1)
    awk '$2 > 5242880' "$T/sized" > "$T/large" || no_versions
    mv "$T/large" "$T/sized" || no_versions
    ;;
  *) no_versions ;;
esac
cut -d ' ' -f 3- "$T/sized" > "$T/versions" || no_versions
same_count "$T/versions" "$T/sized" || no_versions
scan_list versions "$T/versions"

# outside-owned-paths (OWN2): the shell twin of the TypeScript owned-scope rule. Each list is read once;
# every comparison is a literal string comparison in awk or a quoted case pattern, so * ? [ ] in an
# entry or a path never act as a glob, and nothing is evaluated.
owned_malformed=0
# $1 list file, $2 owned|expected, $3 output file. Malformed (any of: not a readable regular file,
# a NUL byte, a blank or whitespace-only line, a carriage return, __proto__, constructor, prototype)
# returns 1. Owned entries are trimmed and lose trailing slashes (never down to nothing), as in
# normalizePrefix; expected entries are kept exactly.
read_owned_list() {
  : > "$3"
  [ -f "$1" ] && [ -r "$1" ] || return 1
  no_nul "$1" || return 1
  awk -v mode="$2" '
    {
      if (index($0, "\r") > 0 || $0 ~ /^[[:space:]]*$/ || $0 == "__proto__" || $0 == "constructor" || $0 == "prototype") bad = 1
      e = $0
      if (mode == "owned") {
        sub(/^[[:space:]]+/, "", e); sub(/[[:space:]]+$/, "", e)
        while (length(e) > 1 && substr(e, length(e), 1) == "/") e = substr(e, 1, length(e) - 1)
      }
      print e
    }
    END { exit bad ? 3 : 0 }
  ' "$1" > "$3" 2>/dev/null
}
# True when $1 is a generated barrel as in isGeneratedBarrel: a regular, non-symlink index.ts whose first
# line is the marker and whose other lines are blank or export * from "./<specifier>.js"; with no
# // and no .. segment in the specifier.
is_generated_barrel() {
  case "$1" in index.ts | */index.ts) ;; *) return 1 ;; esac
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  no_nul "$1" || return 1
  awk '
    NR == 1 { if ($0 != "// @generated by @hexagen/sync") bad = 1; next }
    $0 ~ /^[[:space:]]*$/ { next }
    $0 ~ /^export \* from "\.\/[A-Za-z0-9._\/-]+\.js";$/ {
      spec = substr($0, 18, length($0) - 17 - 5)
      if (index(spec, "//") > 0) bad = 1
      n = split(spec, seg, "/")
      for (i = 1; i <= n; i++) if (seg[i] == "..") bad = 1
      next
    }
    { bad = 1 }
    END { exit (NR < 1 || bad) ? 1 : 0 }
  ' "./$1" 2>/dev/null
}
if [ "$owned_set" = 1 ]; then
  read_owned_list "$owned_file" owned "$T/owned.list" || owned_malformed=1
  if [ "$expected_set" = 1 ]; then
    read_owned_list "$expected_file" expected "$T/expected.list" || owned_malformed=1
  else
    : > "$T/expected.list"
  fi
  if [ "$owned_malformed" = 1 ]; then
    if [ -s "$T/files" ]; then
      while IFS= read -r f; do
        say "outside-owned-paths: $f"
        findings=$((findings + 1))
      done < "$T/files"
    else
      say "outside-owned-paths: "
      findings=$((findings + 1))
    fi
  else
    awk '
      FILENAME == ARGV[1] { o[++n] = $0; next }
      FILENAME == ARGV[2] { e[$0] = 1; next }
      {
        ok = 0
        for (i = 1; i <= n && !ok; i++) {
          p = o[i]
          if (p != "" && (($0 "") == (p "") || substr($0, 1, length(p) + 1) == (p "/"))) ok = 1
        }
        if (!ok && ($0 in e)) ok = 1
        if (!ok) print
      }
    ' "$T/owned.list" "$T/expected.list" "$T/files" > "$T/unowned" || { echo "lane-diff-check: the owned paths could not be matched" >&2; exit 2; }
    while IFS= read -r f; do
      if is_generated_barrel "$f"; then
        case "$f" in */*) bdir=${f%/*} ;; *) bdir='' ;; esac
        belongs=0
        while IFS= read -r p; do
          case "$p" in '' | /*) continue ;; esac
          case "$p" in */*) pdir=${p%/*} ;; *) pdir='' ;; esac
          if [ "$pdir" = "$bdir" ] || [ "$bdir" = "$p" ]; then belongs=1; break; fi
          case "$bdir" in "$p"/*) belongs=1; break ;; esac
        done < "$T/owned.list"
        [ "$belongs" = 1 ] && continue
      fi
      say "outside-owned-paths: $f"
      findings=$((findings + 1))
    done < "$T/unowned"
  fi
fi

if [ -n "$brief" ]; then
  {
    grep -oE '(packages|apps|docs|bin|scripts|tests|deploy|installation)[A-Za-z0-9_.-]*/[A-Za-z0-9_./-]*[A-Za-z0-9_.-]' "$brief"
    # Root-level files named in the brief, e.g. README.md or tsconfig.json.
    grep -oE '(^|[^A-Za-z0-9_./-])[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(md|json|ts|tsx|js|mjs|cjs|yml|yaml|txt|sh|toml)([^A-Za-z0-9_./-]|$)' "$brief" | sed 's/^[^A-Za-z0-9_]*//; s/[^A-Za-z0-9]*$//'
  } | sed 's/[.,:;)]*$//' | sort -u > "$T/brief-paths"
  while IFS= read -r f; do
    hit=0
    while IFS= read -r p; do
      case "$f" in "$p" | "$p"/* | "${p%/}"/*) hit=1; break ;; esac
    done < "$T/brief-paths"
    [ "$hit" = 1 ] && continue
    if [ "$strict" = 1 ]; then say "outside-brief: $f"; findings=$((findings + 1)); else say "outside-brief (warning): $f"; warnings=$((warnings + 1)); fi
  done < "$T/files"
fi

n=$(wc -l < "$T/files" | tr -d ' ')
say "lane-diff-check: $n file(s) reviewed against ${base:-HEAD}, $findings finding(s), $warnings warning(s)"
[ "$findings" = 0 ]
