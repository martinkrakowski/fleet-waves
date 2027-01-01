/**
 * Mutation-proof host run: one foreground command copies a caller's worktree
 * into a private folder, binds that copy to the exact diff the caller gave,
 * optionally reverts the source patch, and runs the test command there.
 * The caller's repository is read only; no `git worktree add` is ever used.
 *
 * All host output is decoded once at this boundary. A lost host connection lets
 * the script run to its own limit; a test program that starts its own session is
 * outside `timeout`, and no process search or signalling is performed here.
 *
 * A fixed completion reporter marks the run complete only after the JSON report
 * is whole, then ends the runner at once. Only that marked completion can turn
 * a failed assertion into `fail`; a command that merely writes a report and
 * then crashes remains `error`.
 *
 * What this is for: a shadow measurement of a test command that the caller
 * trusts to be honest, and may be wrong. The command gets no path of the
 * caller's checkout: that path arrives on standard input, and before install,
 * build and tests start the copy is made independent of the checkout and the
 * files that name it are deleted. This is no sandbox. The command runs as the
 * same user, and it makes the report the answer is read from, so an answer is
 * not evidence against a command that sets out to mislead. It must not decide a
 * gate, a review or a merge; `ShadowMutationProofPort.mode` says so in the type.
 *
 * What the command may reach depends on the slot program. Behind
 * `bin/gate-sandbox` the memory and the number of processes are limited, there
 * is no network, and other worktrees are absent: the copy lies beside the
 * caller's worktree, as a linked worktree whose `.git` is a plain file, and
 * everything the command reads and writes lies inside that one folder. Behind
 * plain `bin/gate-slot` there is a slot and a time limit only: no limit on
 * memory or processes, no network is cut, and the folders beside the copy —
 * the caller's worktree among them — can be listed and read by the command.
 * Neither program is handed the path of the checkout: it travels on standard
 * input, and every file that named it is gone before the command starts.
 *
 * The copy is made where the worktree really is. The path of the caller is
 * resolved before the folder beside it is named, so a link in that path cannot
 * hide the copy from the command — the command sees the copy at the place the
 * slot program shows it — and a path that ends in a dot does not put the copy
 * inside the checkout. The folder of the command itself carries the name of
 * the run, so a repository that holds a folder of that name is measured as
 * well and its own folder is left untouched.
 *
 * Git never reads a file of the checkout under the settings of the checkout:
 * - `readDiff` uses a private git folder with settings of its own, a copy of the
 *   index and the checkout's objects to read from. A filter or diff program that
 *   an attributes file names has no definition there, whatever the checkout's
 *   settings say and whenever they change. A nested repository is compared by
 *   its commit only, since a look at its files would use its own settings; one
 *   that is checked out is refused. The check of the settings before it only
 *   gives an early, clear refusal.
 * - In the checkout itself git only lists its setting names and locates its git
 *   folder (`config`, `rev-parse`). Neither reads the index or another file.
 * Every other git call of a run works in the copy, which has settings of its own
 * too; a diff that names anything in a `.git` folder is refused.
 */

import {
  MUTATION_DIFF_MAX_LENGTH,
  type MutationProofPort,
  type MutationProofRevertedRunRead,
  type MutationProofRunRead,
  type MutationProofTestRun,
} from '@fleet/evidence-and-acceptance';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import { readGateSlotCapacity } from './GateSlotBudget.helper.js';
import {
  checkCloneConfigTrusted,
  CLONE_GIT_CONFIG_PINS,
  CLONE_LOCAL_GIT_ENV_VARS,
  RECORDED_OBJECTS_GIT_ENV_VARS,
} from './GitClonePinning.helper.js';
import {
  ABS_PATH_SH, decodeSuite, isTransportOk, MAX_PROTOCOL_SLACK, MAX_REPORT_BYTES,
  STATE_ROOT_SH, TMP_BASE_SH,
} from './HostTestProof.helper.js';

export interface MutationProofRunOptions {
  /** Executor of the host that holds the worktree. */
  readonly executor: CommandExecutorPort;
  readonly gateSlot: { readonly path: string; readonly slots: number };
  /** Wall-clock budget of each short read; default 30 000 ms. */
  readonly commandTimeoutMs?: number;
  /** Wall-clock budget of the copy, install, build and tests; 1..1500 s, default 1500. */
  readonly workSeconds?: number;
}

export const LOCK_WAIT_SECONDS = 600;
export const SLOT_WAIT_SECONDS = 600;
export const KILL_GRACE_SECONDS = 10;
/** Wall-clock budget of the preparation step, outside the slot; the port's limit counts it plus its kill grace. */
export const MUTATION_PREP_SECONDS = 120;
/** Age at which the sweep of killed runs may take a record whose lock is free. */
export const MUTATION_SWEEP_AGE_SECONDS = 3000;
/** Largest work budget one run may ask for; the longest run stays below the sweep age. */
export const MUTATION_MAX_WORK_SECONDS = 1500;
const BASE_COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_COMMAND_ENTRIES = 64;
const MAX_COMMAND_ENTRY_BYTES = 64 * 1024;
const MUTATION_RUNNER_COMPLETE_CODE = 86;
const ERROR_RUN: MutationProofTestRun = { result: 'error', testCount: 0 };
const TIMEOUT_RUN: MutationProofTestRun = { result: 'timeout', testCount: 0 };
const REFUSAL_WORDS = new Set(['no-slot', 'install-failed', 'setup-failed', 'worktree-changed', 'link-outside']);
const SUITE_STATUSES = new Set(['passed', 'failed']);
const ASSERTION_STATUSES = new Set(['passed', 'failed', 'pending', 'skipped', 'todo']);
const RESERVED_JSON_KEYS = ['__proto__', 'constructor', 'prototype'] as const;

/** A port whose answers are a shadow measurement and never the ground of a gate decision. */
export interface ShadowMutationProofPort extends MutationProofPort {
  readonly mode: 'shadow';
}

/** The one diff command used for the read and the copy's binding check. */
export const MUTATION_DIFF_GIT_ARGS = [
  '-c', 'core.quotePath=true', 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
  '--full-index', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '-U3',
  '--diff-algorithm=myers', '--no-indent-heuristic', '--ignore-submodules=dirty',
] as const;

const GIT_PINS_SH = CLONE_GIT_CONFIG_PINS.join(' ');
const DIFF_FLAGS_SH = MUTATION_DIFF_GIT_ARGS.join(' ');
const COPY_GIT_ENV_SH = [
  'GIT_CONFIG_NOSYSTEM=1', 'GIT_CONFIG_GLOBAL=/dev/null', 'GIT_OPTIONAL_LOCKS=0',
  ...CLONE_LOCAL_GIT_ENV_VARS, ...RECORDED_OBJECTS_GIT_ENV_VARS,
].filter((value, index, all) => all.indexOf(value) === index).join(' ');

/** `found=` one absolute path that `rev-parse` gives for the checkout `$wt`; line breaks are refused. */
const REV_PARSE_SH = String.raw`nl='
'
rev_parse() {
  found=$(env ${COPY_GIT_ENV_SH} git -C "$wt" ${GIT_PINS_SH} rev-parse --path-format=absolute "$@" 2>/dev/null && printf x) || return 1
  found=${"$"}{found%"$nl"x}
  case $found in *"$nl"*) return 1;; esac
}
`;

/** Walk the folders above `$name`; `$linked` is yes when one of them is a link under the folder `$1`. */
const LINKED_PARENT_SH = String.raw`linked_parent() {
  linked=no; p=$name
  while :; do
    case $p in */*) p=${"$"}{p%/*};; *) break;; esac
    [ ! -L "$1/$p" ] || linked=yes
  done
}
`;

/** Sort the changed names: what the checkout holds as a file or link is copied, the rest is deleted. */
const SORT_NAMES_SH = LINKED_PARENT_SH + String.raw`wt=$1; in=$2; shift 2
for name do
  case /$name/ in *//*|*/./*|*/../*|*/.git/*) exit 1;; esac
  linked_parent "$wt"
  if [ "$linked" = no ] && { [ -L "$wt/$name" ] || [ -f "$wt/$name" ]; }; then printf "%s\0" "$name" >> "$in/copy.names"
  else printf "%s\0" "$name" >> "$in/delete.names"; fi
done`;

/** Refuse a name behind a link of the copy; with `delete`, remove the others. */
const PLACE_NAMES_SH = LINKED_PARENT_SH + String.raw`work=$1; act=$2; shift 2
for name do
  linked_parent "$work"
  [ "$linked" = no ] || exit 1
  [ "$act" != delete ] || rm -f -- "$work/$name" || exit 1
done`;

/**
 * Preparation, outside the slot and under its own short limit: make the copy in
 * a folder beside the caller's worktree, bind it to the diff, revert the source
 * patch, pack the objects, then hide the repository data below the folder of the
 * run and leave a plain `.git` file, so the slot program accepts the folder as a
 * linked worktree and the host runs no git in the copy afterwards.
 * Positional arguments: base commit, private folder, record folder, bytes of
 * the diff, bytes of the source patch, `yes` for the reverted run, object format.
 */
export const MUTATION_PROOF_PREP_SCRIPT = String.raw`
` + ABS_PATH_SH + String.raw`exec >/dev/null 2>&1
set -f
umask 077
base=$1; tmp=$2; dir=$3
trap 'exit 143' HUP INT TERM
` + REV_PARSE_SH + String.raw`IFS= read -r wt < "$tmp/stdin" || exit 3
abs_path "$wt" || exit 3
# The worktree is taken where it really is: a link in the path of the caller would leave the copy
# where the command cannot see it, and a path that ends in a dot would put the copy in the checkout.
wt=$(cd -- "$wt" && pwd -P && printf x) || exit 3
wt=${"$"}{wt%"$nl"x}
# One line without control characters: the record and the .git file hold one path per line.
case $wt in *[[:cntrl:]]*) exit 3;; esac
wtparent=${"$"}{wt%/*}
[ -n "$wtparent" ] || exit 3
case $wtparent in /|*//*|*/.|*/./*|*/..|*/../*) exit 3;; esac
# The folder of the programs goes into PATH, where a colon would split it into two others.
case $wtparent in *:*) exit 3;; esac
proof=${"$"}{tmp##*/}
work=$wtparent/$proof
# The record is written once the folder is there, so it never names a folder that was there before.
# A signal between the two waits until the record is written; whoever stops the run then finds the copy.
stopped=
trap 'stopped=yes' HUP INT TERM
(trap '' HUP INT TERM; exec mkdir -m 700 -- "$work") || exit 3
printf '%s\n' "$wtparent" > "$dir/workbase" || { rmdir -- "$work"; exit 3; }
trap 'exit 143' HUP INT TERM
[ -z "$stopped" ] || exit 143
# The folder of the command carries the name of this run, so a repository cannot hold it.
mut=$work/.$proof
mkdir -p -- "$tmp/in" "$tmp/tmp" "$tmp/template" || exit 3
cd -- "$work" || exit 3
tail -n +2 < "$tmp/stdin" > "$tmp/in/body" || exit 3
head -c "$4" < "$tmp/in/body" > "$tmp/in/diff" || exit 3
tail -c +"$(($4 + 1))" < "$tmp/in/body" > "$tmp/in/rest" || exit 3
head -c "$5" < "$tmp/in/rest" > "$tmp/in/source.patch" || exit 3
tail -c +"$(($5 + 1))" < "$tmp/in/rest" > "$tmp/in/args" || exit 3
cgit() { env ${COPY_GIT_ENV_SH} git -C "$work" ${GIT_PINS_SH} "$@"; }
rev_parse --git-common-dir || exit 3
common=$found
abs_path "$common" || exit 3
[ -d "$common/objects" ] || exit 3
if [ "$7" = sha256 ]; then cgit init -q --template="$tmp/template" --object-format=sha256 "$work" || exit 3
else cgit init -q --template="$tmp/template" "$work" || exit 3; fi
mkdir -p -- "$work/.git/objects/info" || exit 3
printf '%s\n' "$common/objects" > "$work/.git/objects/info/alternates" || exit 3
cgit read-tree "$base" || exit 3
cgit checkout-index -a || exit 3
# The names come from the given diff, never from a read of the checkout; the binding below proves them complete.
: > "$tmp/in/names"
if [ -s "$tmp/in/diff" ]; then
  cgit apply --numstat -z --whitespace=nowarn "$tmp/in/diff" > "$tmp/in/numstat" || exit 6
  awk 'BEGIN{RS="\0"} { sub(/^[^\t]*\t[^\t]*\t/, ""); printf "%s\0", $0 }' "$tmp/in/numstat" > "$tmp/in/names" || exit 3
fi
xargs -0 -r -a "$tmp/in/names" sh -c '${SORT_NAMES_SH}' fleet-mutation-sort "$wt" "$tmp/in" || exit 6
if [ -s "$tmp/in/delete.names" ]; then xargs -0 -r -a "$tmp/in/delete.names" sh -c '${PLACE_NAMES_SH}' fleet-mutation-place "$work" delete || exit 6; fi
if [ -s "$tmp/in/copy.names" ]; then
  xargs -0 -r -a "$tmp/in/copy.names" sh -c '${PLACE_NAMES_SH}' fleet-mutation-place "$work" check || exit 6
  # tar reads escapes in a folder given with -C, so both start in their folder instead.
  (cd -- "$wt" && exec tar --null --verbatim-files-from --no-recursion -T "$tmp/in/copy.names" -cf -) | tar --no-recursion -xf - || exit 3
  GIT_LITERAL_PATHSPECS=1 cgit add -A -f -N --pathspec-from-file="$tmp/in/copy.names" --pathspec-file-nul || exit 3
fi
find . -path ./.git -prune -o -type l -exec sh -c '
  work=$1; shift
  for link do
    target=$(readlink -- "$link") || exit 1
    case $target in /*) exit 1;; esac
    dir=${"$"}{link%/*}
    resolved=$(realpath -m -- "$dir/$target") || exit 1
    case $resolved in "$work"/*) ;; *) exit 1;; esac
  done
' fleet-mutation-link "$work" {} + || exit 7
cgit ${DIFF_FLAGS_SH} "$base" -- > "$tmp/in/copy.diff" || exit 3
cmp -s -- "$tmp/in/diff" "$tmp/in/copy.diff" || exit 6
if [ "$6" = yes ]; then
  [ -s "$tmp/in/source.patch" ] || exit 8
  cgit apply -R --check --whitespace=nowarn "$tmp/in/source.patch" || exit 8
  cgit apply -R --whitespace=nowarn "$tmp/in/source.patch" || exit 8
  cgit apply --check --whitespace=nowarn "$tmp/in/source.patch" || exit 8
fi
# From here on nothing needs the checkout: keep the objects of the index, then drop every file that names it.
cgit pack-objects -q --indexed-objects --window=0 "$work/.git/objects/pack/pack" </dev/null >/dev/null || exit 3
rm -f -- "$work/.git/objects/info/alternates" "$tmp/stdin" || exit 3
# The command's own folder: a name the repository itself may not carry, holding the report, the exit
# code and the repository data, and a plain .git file that makes the copy a linked worktree.
mkdir -- "$mut" || exit 3
{ cat -- "$tmp/in/args"; printf '%s\0' --reporter=json "--outputFile=$mut/report.json" --maxWorkers=2 --coverage.enabled=false "--reporter=$mut/mutation-reporter.mjs"; } > "$mut/args" || exit 3
cat > "$mut/mutation-reporter.mjs" <<'FLEET_MUTATION_REPORTER'
import { readFile, writeFile } from "node:fs/promises";
const prefix = "--outputFile=";
const outputs = process.argv.filter((arg) => arg.startsWith(prefix));
const report = outputs.at(-1)?.slice(prefix.length);
export default class MutationReporter {
  async onTestRunEnd(_modules, unhandledErrors) {
    if (!report || (unhandledErrors?.length ?? 0) > 0) return;
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      try {
        const text = await readFile(report, "utf8");
        JSON.parse(text);
        await writeFile(report + ".complete", "complete\n", { flag: "wx" });
        process.exit(${MUTATION_RUNNER_COMPLETE_CODE});
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}
FLEET_MUTATION_REPORTER
mv -- "$work/.git" "$mut/git" || exit 3
printf 'gitdir: %s\n' "$mut/git" > "$work/.git" || exit 3
mkdir -p -- "$mut/git/info" || exit 3
printf '/%s/\n' ".$proof" >> "$mut/git/info/exclude" || exit 3
exit 0
`;

/**
 * Install, build and tests, behind the slot: the copy beside the caller's
 * worktree is the current folder, and everything the command reads and writes
 * lies inside it. The host's temporary folder is used only for `TMPDIR` when it
 * is still visible there. The install asks no network.
 */
export const MUTATION_PROOF_INNER_SCRIPT = String.raw`
exec 8>&- 9>&-
exec >/dev/null 2>&1
set -f
umask 077
trap 'exit 143' HUP INT TERM
tmp=$2
work=$(pwd -P)
mut=$work/.${"$"}{work##*/}
[ -f "$mut/args" ] || exit 3
tmpdir=$TMPDIR
[ -n "$tmpdir" ] || tmpdir=/tmp
if [ -d "$tmp/tmp" ]; then
  tmpdir=$tmp/tmp
  # Output of the slot program that named the checkout before the command started is gone as well.
  : > "$tmp/stderr"
fi
PATH="$work/node_modules/.bin:$PATH"
clean() { env -i PATH="$PATH" HOME="$HOME" ${"$"}{LANG:+"LANG=$LANG"} TMPDIR="$tmpdir" "$@"; }
clean env YARN_ENABLE_NETWORK=0 YARN_ENABLE_TELEMETRY=0 yarn install --immutable || exit 4
clean yarn build || exit 5
xargs -0 -x -a "$mut/args" env -i PATH="$PATH" HOME="$HOME" ${"$"}{LANG:+"LANG=$LANG"} TMPDIR="$tmpdir" sh -c 'code=$1; shift; "$@"; printf "%s\n" "$?" > "$code"' fleet-test "$mut/code" </dev/null
exit 0
`;

/**
 * `remove_own <folder> <recorded parent> <name of the run>`: the one way a folder is removed.
 * It removes nothing but the folder that carries the name of a run directly in the recorded
 * parent: a real folder of this user, which neither is nor holds the checkout `$checkout`.
 * `read_line <file>`: `$line` is the whole first line of a plain file, and empty when it has none.
 */
export const MUTATION_PROOF_REMOVE_SH = ABS_PATH_SH + TMP_BASE_SH + String.raw`read_line() {
  line=
  [ -f "$1" ] && [ ! -L "$1" ] && IFS= read -r line < "$1" || line=
}
run_name_ok() {
  case $1 in fleet-mutation-proof.??????) ;; *) return 1;; esac
  case ${"$"}{1#fleet-mutation-proof.} in *[!A-Za-z0-9._-]*) return 1;; esac
}
may_remove() {
  run_name_ok "$3" && tmp_base_ok "$2" && [ "$1" = "$2/$3" ] || return 1
  [ -d "$1" ] && [ ! -L "$1" ] && [ -O "$1" ] || return 1
  case $checkout/ in "$1"/*) return 1;; esac
}
remove_own() {
  may_remove "$1" "$2" "$3" || return 0
  rm -rf -- "$1" && return 0
  # A test may have left a closed folder in it.
  chmod -R u+rwX -- "$1"
  sleep 1
  rm -rf -- "$1"
  return 0
}
`;

/** Sweep what killed runs left, then make and record the private folder `$tmp`; `finish` removes it and the folder beside the worktree. */
const PRIVATE_FOLDER_SH = String.raw`
` + STATE_ROOT_SH + String.raw`unset checkout line
` + MUTATION_PROOF_REMOVE_SH + String.raw`while [ "$state" != / ] && [ "${"$"}{state%/}" != "$state" ]; do state=${"$"}{state%/}; done
root=$state/fleet-v2/mutation-proof
tmp=; dir=; work=; stage=; before=
finish() {
  trap '' EXIT HUP INT TERM
  cd / || :
  # A stage is named before its job starts; the job is there once the last background pid is a new one.
  if [ -n "$stage" ] && [ "$!" != "$before" ]; then
    # Every job is one process, which passes the signal on to all it runs. A job that is just
    # starting can lose a signal, so it is told again until it has ended.
    while kill -TERM "$!" 2>/dev/null; do sleep 0.1; done
    wait "$!"
    # A limit program that is stopped just as it starts its command leaves that command in its own group,
    # without a limit. The group gets the same grace; a group that is not there ends this at once.
    told=0
    while [ "$told" -lt ${KILL_GRACE_SECONDS * 20} ] && kill -s TERM -- "-$!" 2>/dev/null; do
      told=$((told + 1))
      [ "$told" -le ${KILL_GRACE_SECONDS * 10} ] || kill -s KILL -- "-$!" 2>/dev/null
      sleep 0.1
    done
  fi
  if [ -n "$dir" ]; then
    read_line "$dir/workbase"
    [ -n "$work" ] || work=$line/${"$"}{tmp##*/}
    remove_own "$work" "$line" "${"$"}{tmp##*/}"
  fi
  remove_own "$tmp" "$tmpbase" "${"$"}{tmp##*/}"
  remove_own "$dir" "$root" "${"$"}{tmp##*/}"
  exit "$1"
}
stop() { finish 143; }
trap stop EXIT
trap stop HUP INT TERM
cd / || finish 3
unset OLDPWD
tmp_base_ok "$tmpbase" && tmp_base_ok "$state" || finish 3
mkdir -p -- "$root" 2>/dev/null || finish 3
swept=0
for rec in "$root"/*; do
  [ -d "$rec" ] && [ ! -L "$rec" ] || continue
  recwork=
  read_line "$rec/started"; started=$line
  case $started in ''|*[!0-9]*) started=$(stat -c %Y -- "$rec" 2>/dev/null) ;; esac
  case $started in ''|*[!0-9]*) continue;; esac
  [ "$(($(date +%s) - started))" -gt ${MUTATION_SWEEP_AGE_SECONDS} ] || continue
  # A record that still holds its lock belongs to a live run, however old its start line says.
  if [ -f "$rec/live" ] && [ ! -L "$rec/live" ]; then flock -n "$rec/live" true 2>/dev/null || continue; fi
  read_line "$rec/tmpbase"; recbase=$line
  read_line "$rec/private"; recpath=$line
  # A record speaks only for the folder that carries its own name, directly in the current temporary base.
  name=${"$"}{rec##*/}
  run_name_ok "$name" || continue
  [ "$recbase" = "$tmpbase" ] && [ "$recpath" = "$tmpbase/$name" ] || continue
  # The folder beside the worktree: only a record with a clean workbase may name it, and only its own name in it.
  read_line "$rec/workbase"; recworkbase=$line
  if may_remove "$recworkbase/$name" "$recworkbase" "$name"; then recwork=$recworkbase/$name; fi
  # An old record without a folder has nothing left to sweep; it goes, and never counts.
  if [ -L "$recpath" ] || [ ! -d "$recpath" ]; then
    if [ -n "$recwork" ]; then
      mv -f -- "$rec/workbase" "$rec/workbase.lost" 2>/dev/null || continue
      (trap '' HUP; remove_own "$recwork" "$recworkbase" "$name") </dev/null >/dev/null 2>&1 &
    fi
    remove_own "$rec" "$root" "$name"
    continue
  fi
  swept=$((swept + 1)); [ "$swept" -le 8 ] || break
  if [ -n "$recwork" ]; then
    mv -f -- "$rec/workbase" "$rec/workbase.lost" 2>/dev/null || continue
  fi
  mv -f -- "$rec/private" "$rec/private.lost" 2>/dev/null || continue
  if [ -n "$recwork" ]; then (trap '' HUP; remove_own "$recwork" "$recworkbase" "$name") </dev/null >/dev/null 2>&1 & fi
  (trap '' HUP; remove_own "$recpath" "$tmpbase" "$name") </dev/null >/dev/null 2>&1 &
  remove_own "$rec" "$root" "$name"
done
tmp=$(mktemp -d "$tmpbase/fleet-mutation-proof.XXXXXX") || finish 3
[ ! -e "$root/${"$"}{tmp##*/}" ] || finish 3
dir=$root/${"$"}{tmp##*/}
mkdir -m 700 -- "$dir" || finish 3
printf '%s\n' "$tmpbase" > "$dir/tmpbase" || finish 3
printf '%s\n' "$tmp" > "$dir/private" || finish 3
date +%s > "$dir/started" || finish 3
`;

/**
 * The diff of the checkout `$1` against `$2`, read through a private git folder
 * (see the header). Exit 4: there are untracked files; 5: a nested repository is
 * checked out. The index copy keeps its time: git compares it with the times of
 * the files to find a late edit.
 */
const READ_DIFF_SCRIPT = PRIVATE_FOLDER_SH + REV_PARSE_SH + String.raw`wt=$1; own=$tmp/read/.git
rev_parse --show-prefix && [ -z "$found" ] || finish 3
rev_parse --git-common-dir && abs_path "$found" && [ -d "$found/objects" ] || finish 3
common=$found
rev_parse --git-path index && abs_path "$found" && [ -f "$found" ] || finish 3
mkdir -p -- "$tmp/template" || finish 3
env ${COPY_GIT_ENV_SH} git init -q --template="$tmp/template" --object-format="$3" "$tmp/read" || finish 3
mkdir -p -- "$own/info" "$own/objects/info" || finish 3
printf '%s\n' "$common/objects" > "$own/objects/info/alternates" || finish 3
cp -p -- "$found" "$own/index" || finish 3
for shared in "${"$"}{found%/*}"/sharedindex.*; do
  [ ! -f "$shared" ] || cp -p -- "$shared" "$own/" || finish 3
done
[ ! -f "$common/info/exclude" ] || cp -- "$common/info/exclude" "$own/info/exclude" || finish 3
pgit() { env ${COPY_GIT_ENV_SH} GIT_DIR="$own" GIT_WORK_TREE="$wt" GIT_INDEX_FILE="$own/index" git -C "$wt" ${GIT_PINS_SH} "$@"; }
pgit ls-files --stage -z > "$tmp/stage" || finish 3
awk 'BEGIN{RS="\0"} /^160000 / { sub(/^[^\t]*\t/, ""); printf "%s\0", $0 }' "$tmp/stage" > "$tmp/nested" || finish 3
xargs -0 -r -a "$tmp/nested" sh -c 'wt=$1; shift; for name do [ ! -e "$wt/$name/.git" ] || exit 1; done' fleet-mutation-nested "$wt" || finish 5
pgit ls-files --others --exclude-standard -z > "$tmp/untracked" || finish 3
[ ! -s "$tmp/untracked" ] || finish 4
pgit ${DIFF_FLAGS_SH} "$2" -- || finish 3
finish 0
`;

/** One foreground host command; the worktree path, both patches and the test command travel on stdin. */
export const MUTATION_PROOF_OUTER_SCRIPT = PRIVATE_FOLDER_SH + String.raw`cat > "$tmp/stdin" || finish 3
read_line "$tmp/stdin"
# Kept in this shell only, so that no removal can reach the checkout.
checkout=$(cd -- "$line" 2>/dev/null && pwd -P)
command exec 9>"$dir/live" || finish 3
flock 9 || finish 3
before=$!; stage=prep
timeout -k ${KILL_GRACE_SECONDS} ${MUTATION_PREP_SECONDS} sh -c "${"$"}{11}" fleet-mutation-proof-prep "$1" "$tmp" "$dir" "$5" "$6" "$7" "$8" 2>"$tmp/stderr" &
wait "$!"
rc=$?; stage=; word=
case $rc in
  0) ;;
  6) word=worktree-changed;; 7) word=link-outside;; 8) word=patch-not-reverted;;
  *) word=setup-failed;;
esac
if [ -n "$word" ]; then
  printf 'WORD %s\nCODE 0\n' "$word"
  finish 0
fi
proof=${"$"}{tmp##*/}
read_line "$dir/workbase"
tmp_base_ok "$line" || finish 3
# Only the whole path ever goes into this variable: a stopped run removes what it names.
work=$line/$proof
[ -d "$work" ] || finish 3
cd -- "$work" || finish 3
# This shell takes the lock and its job inherits it: a program that waits for the lock and then starts
# the job could be stopped just as it starts it, and the job would go on alone.
command exec 8>>"$root/host.lock" || finish 3
before=$!; stage=lock
flock -w ${LOCK_WAIT_SECONDS} -E 76 8 &
wait "$!"
rc=$?; stage=
case $rc in
  0) ;;
  76) printf 'WORD no-slot\nCODE 0\n'; finish 0;;
  *) printf 'WORD setup-failed\nCODE 0\n'; finish 0;;
esac
before=$!; stage=slot
# The two settings stand before the program: env would take a path of the slot program with "=" for a setting.
FLEET_V2_GATE_SLOTS="$3" FLEET_V2_GATE_WAIT_MAX_SECONDS=${SLOT_WAIT_SECONDS} "$2" timeout -k ${KILL_GRACE_SECONDS} "$4" sh -c "${"$"}{10}" fleet-mutation-proof-inner "$1" "$tmp" "$5" "$6" "$7" "$8" 2>"$tmp/stderr" &
wait "$!"
rc=$?; stage=; word=
case $rc in
  0) word=done;; 4) word=install-failed;; 5) word=build-failed;;
  75) if [ "$(tail -n 1 -- "$tmp/stderr")" = 'gate-slot: no slot within the wait limit' ]; then word=no-slot; fi;;
  124|137) word=timeout;;
  *) word=setup-failed;;
esac
[ -n "$word" ] || word=setup-failed
printf 'WORD %s\n' "$word"
mut=$work/.$proof
code=0
if [ -d "$mut" ] && [ ! -L "$mut" ] && [ -f "$mut/code" ] && [ ! -L "$mut/code" ]; then IFS= read -r code < "$mut/code"; fi
case $code in ''|*[!0-9]*) code=0;; esac
if [ -d "$mut" ] && [ ! -L "$mut" ] && [ -f "$mut/report.json.complete" ] && [ ! -L "$mut/report.json.complete" ]; then
  [ "$code" = 86 ] || code=87
else
  [ "$code" = 86 ] && code=87
fi
printf 'CODE %s\n' "$code"
if [ -d "$mut" ] && [ ! -L "$mut" ] && [ -f "$mut/report.json" ] && [ ! -L "$mut/report.json" ]; then head -c "$9" < "$mut/report.json" || :; fi
finish 0
`;

type ValidOptions = {
  readonly executor: CommandExecutorPort;
  readonly gateSlot: { readonly path: string; readonly slots: number };
  readonly commandTimeoutMs: number;
  readonly workSeconds: number;
};

function readOptions(input: unknown): ValidOptions | null {
  try {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
    const o = input as Record<string, unknown>;
    if (Object.keys(o).some((key) => !['executor', 'gateSlot', 'commandTimeoutMs', 'workSeconds'].includes(key))) return null;
    const executor = o['executor'];
    if (executor === null || typeof executor !== 'object' || typeof (executor as { run?: unknown }).run !== 'function') return null;
    const slot = o['gateSlot'];
    if (slot === null || typeof slot !== 'object' || Array.isArray(slot)) return null;
    const fields = slot as Record<string, unknown>;
    const keys = Object.keys(fields);
    if (keys.length !== 2 || !keys.includes('path') || !keys.includes('slots')) return null;
    const path = fields['path'];
    const slots = fields['slots'];
    if (typeof path !== 'string' || !path.startsWith('/') || /[\0\r\n]/.test(path)) return null;
    if (!Number.isSafeInteger(slots) || (slots as number) < 1 || (slots as number) > 64) return null;
    const timeout = o['commandTimeoutMs'];
    if (timeout !== undefined && (!Number.isSafeInteger(timeout) || (timeout as number) < 1)) return null;
    const work = o['workSeconds'];
    if (work !== undefined && (!Number.isSafeInteger(work) || (work as number) < 1 || (work as number) > MUTATION_MAX_WORK_SECONDS)) return null;
    return { executor: executor as CommandExecutorPort, gateSlot: { path, slots: slots as number },
      commandTimeoutMs: (timeout as number | undefined) ?? 30_000, workSeconds: (work as number | undefined) ?? 1500 };
  } catch { return null; }
}

/** Exact keys and typed fields of one port request; never runs a throwing getter outward. */
function readFields(input: unknown, fields: readonly string[]): Record<string, unknown> | null {
  try {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
    const keys = Object.keys(input);
    if (keys.length !== fields.length || fields.some((field) => !keys.includes(field))) return null;
    const holder = input as Record<string, unknown>;
    const path = holder['worktreePath'];
    if (typeof path !== 'string' || !path.startsWith('/') || /[\0\r\n]/.test(path)) return null;
    const base = holder['baseCommit'];
    if (typeof base !== 'string' || !BASE_COMMIT_PATTERN.test(base)) return null;
    const values: Record<string, unknown> = { worktreePath: path, baseCommit: base };
    if (fields.includes('testCommand')) {
      const command = holder['testCommand'];
      if (!Array.isArray(command) || command.length < 1 || command.length > MAX_COMMAND_ENTRIES) return null;
      const entries: string[] = [];
      for (let index = 0; index < command.length; index += 1) {
        if (!Object.hasOwn(command, index)) return null;
        const entry = command[index];
        if (typeof entry !== 'string' || entry.length === 0 || entry.includes('\0') ||
            entry.length > MAX_COMMAND_ENTRY_BYTES || Buffer.byteLength(entry, 'utf8') > MAX_COMMAND_ENTRY_BYTES) return null;
        entries.push(entry);
      }
      values['testCommand'] = entries;
    }
    for (const field of ['diff', 'sourcePatch']) {
      if (fields.includes(field)) {
        const value = holder[field];
        if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MUTATION_DIFF_MAX_LENGTH) return null;
        values[field] = value;
      }
    }
    return values;
  } catch { return null; }
}

async function call(executor: CommandExecutorPort, argv: readonly string[], options: CommandRunOptions): Promise<CommandRunResult | null> {
  try { return await executor.run(argv, options); } catch { return null; }
}

interface HostAnswer { readonly word: string; readonly code: number; readonly report: string; }

function decodeAnswer(stdout: string): HostAnswer | null {
  const first = stdout.indexOf('\n');
  const second = stdout.indexOf('\n', first + 1);
  if (first < 0 || second < 0) return null;
  const head = /^WORD ([a-z-]+)$/.exec(stdout.slice(0, first));
  const code = /^CODE (\d{1,9})$/.exec(stdout.slice(first + 1, second));
  if (head === null || code === null) return null;
  const value = Number(code[1]);
  return Number.isSafeInteger(value) ? { word: head[1]!, code: value, report: stdout.slice(second + 1) } : null;
}

function hasReservedJsonKey(value: unknown): boolean {
  return value !== null && typeof value === 'object' &&
    RESERVED_JSON_KEYS.some((key) => Object.hasOwn(value, key));
}

/** Decode the finished run once; only the fixed reporter's completion can turn a failed test into `fail`. */
function decodeRun(answer: HostAnswer): MutationProofTestRun {
  const report = answer.report;
  if (answer.word !== 'done' || report.length === 0 || Buffer.byteLength(report, 'utf8') > MAX_REPORT_BYTES || report.includes('\uFFFD')) return ERROR_RUN;
  let parsed: unknown;
  try { parsed = JSON.parse(report); } catch { return ERROR_RUN; }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return ERROR_RUN;
  if (hasReservedJsonKey(parsed)) return ERROR_RUN;
  const suites = (parsed as Record<string, unknown>)['testResults'];
  if (!Array.isArray(suites) || suites.length === 0) return ERROR_RUN;
  let passed = 0;
  let failed = 0;
  for (const suite of suites) {
    if (hasReservedJsonKey(suite)) return ERROR_RUN;
    const assertions = decodeSuite(suite);
    if (assertions === null) return ERROR_RUN;
    const rawAssertions = (suite as Record<string, unknown>)['assertionResults'];
    if (Array.isArray(rawAssertions) && rawAssertions.some((entry) => hasReservedJsonKey(entry))) return ERROR_RUN;
    const status = (suite as Record<string, unknown>)['status'];
    if (typeof status !== 'string' || !SUITE_STATUSES.has(status)) return ERROR_RUN;
    const suiteFailed = assertions.filter((a) => a.status === 'failed').length;
    if ((status === 'failed') !== (suiteFailed > 0)) return ERROR_RUN;
    for (const assertion of assertions) {
      if (!ASSERTION_STATUSES.has(assertion.status)) return ERROR_RUN;
      if (assertion.status === 'passed') passed += 1;
      else if (assertion.status === 'failed') failed += 1;
    }
  }
  if (passed + failed === 0) return ERROR_RUN;
  if (answer.code === MUTATION_RUNNER_COMPLETE_CODE) {
    return failed > 0 ? { result: 'fail', testCount: passed + failed } : { result: 'pass', testCount: passed };
  }
  if (answer.code !== 0) return ERROR_RUN;
  return failed === 0 ? { result: 'pass', testCount: passed } : ERROR_RUN;
}

/** The object format that a full commit id belongs to. */
function objectFormat(commit: string): string {
  return commit.length === 64 ? 'sha256' : 'sha1';
}

function refusal(word: string, reverted: boolean): string {
  if (reverted) return word === 'patch-not-reverted' ? 'source-patch-not-reverted' : 'run-refused';
  if (word === 'patch-not-reverted') return 'source-patch-not-reverted';
  return REFUSAL_WORDS.has(word) ? word : 'unknown-word';
}

/** One mutation-proof port for the host that holds the caller's worktree; nothing is remembered between calls. */
export function createMutationProofPort(options: unknown): ShadowMutationProofPort {
  const valid = readOptions(options);
  const refuse = (reverted: boolean, reason: string) =>
    reverted ? { ok: false, reason: 'run-refused' as const } : { ok: false, reason };
  const runOne = async (request: unknown, fields: readonly string[], reverted: boolean) => {
    if (valid === null) return refuse(reverted, 'setup-failed');
    const parsed = readFields(request, fields);
    if (parsed === null) return refuse(reverted, 'invalid-input');
    const diff = parsed['diff'] as string;
    const sourcePatch = fields.includes('sourcePatch') ? (parsed['sourcePatch'] as string) : '';
    const command = parsed['testCommand'] as readonly string[];
    const timeoutMs = (LOCK_WAIT_SECONDS + SLOT_WAIT_SECONDS + MUTATION_PREP_SECONDS + KILL_GRACE_SECONDS +
      valid.workSeconds + KILL_GRACE_SECONDS + 60) * 1000;
    const input = `${parsed['worktreePath'] as string}\n` + diff + sourcePatch + command.map((entry) => `${entry}\0`).join('');
    const argv = ['sh', '-c', MUTATION_PROOF_OUTER_SCRIPT, 'fleet-mutation-proof',
      parsed['baseCommit'] as string,
      valid.gateSlot.path, String(readGateSlotCapacity(valid.gateSlot.slots)), String(valid.workSeconds),
      String(Buffer.byteLength(diff, 'utf8')), String(Buffer.byteLength(sourcePatch, 'utf8')),
      reverted ? 'yes' : 'no', objectFormat(parsed['baseCommit'] as string),
      String(MAX_REPORT_BYTES + 1), MUTATION_PROOF_INNER_SCRIPT, MUTATION_PROOF_PREP_SCRIPT];
    const result = await call(valid.executor, argv, { timeoutMs, maxBufferBytes: MAX_REPORT_BYTES + MAX_PROTOCOL_SLACK, input });
    if (result === null || !isTransportOk(result)) return refuse(reverted, 'host-unanswered');
    const answer = decodeAnswer(result.stdout);
    if (answer === null) return refuse(reverted, 'unknown-word');
    if (answer.word === 'timeout') return { ok: true, run: TIMEOUT_RUN };
    if (answer.word === 'build-failed') return { ok: true, run: ERROR_RUN };
    if (answer.word === 'done') return { ok: true, run: decodeRun(answer) };
    return { ok: false, reason: refusal(answer.word, reverted) };
  };

  return {
    mode: 'shadow',
    async readDiff(request: unknown) {
      if (valid === null) return { ok: false, reason: 'setup-failed' };
      const parsed = readFields(request, ['worktreePath', 'baseCommit']);
      if (parsed === null) return { ok: false, reason: 'invalid-input' };
      const worktreePath = parsed['worktreePath'] as string;
      const baseCommit = parsed['baseCommit'] as string;
      const timeoutMs = valid.commandTimeoutMs;
      try {
        if ((await checkCloneConfigTrusted(valid.executor, worktreePath, timeoutMs)).outcome !== 'trusted') return { ok: false, reason: 'worktree-untrusted' };
        const diff = await call(valid.executor,
          ['sh', '-c', READ_DIFF_SCRIPT, 'fleet-mutation-diff', worktreePath, baseCommit, objectFormat(baseCommit)],
          { timeoutMs, maxBufferBytes: 4 * MUTATION_DIFF_MAX_LENGTH });
        if (diff?.errorCode === 'max-buffer') return { ok: false, reason: 'diff-too-large' };
        if (diff?.exitCode === 4 && diff.error === undefined) return { ok: false, reason: 'untracked-files-present' };
        if (diff?.exitCode === 5 && diff.error === undefined) return { ok: false, reason: 'worktree-untrusted' };
        if (diff === null || !isTransportOk(diff)) return { ok: false, reason: 'diff-unreadable' };
        if (Buffer.byteLength(diff.stdout, 'utf8') > MUTATION_DIFF_MAX_LENGTH) return { ok: false, reason: 'diff-too-large' };
        if (diff.stdout.includes('\uFFFD')) return { ok: false, reason: 'diff-not-text' };
        return { ok: true, diff: diff.stdout };
      } catch { return { ok: false, reason: 'diff-unreadable' }; }
    },
    async runBaselineTests(request: unknown) {
      return (await runOne(request, ['worktreePath', 'baseCommit', 'diff', 'testCommand'], false)) as MutationProofRunRead;
    },
    async runRevertedTests(request: unknown) {
      return (await runOne(request, ['worktreePath', 'baseCommit', 'diff', 'sourcePatch', 'testCommand'], true)) as MutationProofRevertedRunRead;
    },
  };
}
