/**
 * The batched remote form of the lane diff check's git work (H53).
 *
 * The per-call form issues one command (one `ssh` over the ssh executor) per
 * git call: hundreds per evaluation. The batched form runs the same commands
 * with the same hardening (`env GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL=none GIT_NO_REPLACE_OBJECTS=1 GIT_GRAFT_FILE=<never>
 * git --no-replace-objects -C <worktree> <pinned config>`) inside ONE fixed
 * `sh -c` script per round and returns every raw result as a line-oriented
 * record stream; all decisions stay in the adapter. Two rounds exist because
 * the second round's inputs (the changed paths) come out of the first.
 *
 * The scripts are fixed text. Every caller-controlled value (worktree path,
 * base commit, revision, changed paths) travels as a positional argument or on
 * stdin, never inside the script text. Output is untrusted: it is parsed
 * strictly here and anything malformed is a failed round (fail closed).
 * Content is carried base64-encoded so no byte can forge a record.
 */

import { NO_FETCH_GIT_ENV_VARS } from './GitClonePinning.helper.js';
import { posixQuote } from './SshExecutor.adapter.js';

/** A graft path that never exists (see LaneDiffCheckAdapter). */
const GRAFT_NEVER = '/nonexistent/fleet-v2-lane-diff-check-no-grafts';

/**
 * A folder that is not recorded as a worktree is read without what its own settings add: a lane can write all of it,
 * so nothing found there shows that its settings are those of the clone. A lane recorded as a repository of its own
 * must have its git folder in its place, and git must use that one alone. Every filter driver is then switched off by
 * name, and a repository checked out inside is not entered. A driver name or a path that cannot be passed on safely, and
 * a checked out inner repository, end the round without an answer.
 */
const OWN_REPOSITORY = String.raw`X=; S=
if [ "$F" = own ]; then
  d=$(cd -P -- "$W" && pwd -P) && [ ! -L "$W/.git" ] && [ -d "$W/.git" ] || exit 5
  [ "$(g rev-parse --path-format=absolute --git-dir --git-common-dir 2>/dev/null)" = "$(printf '%s/.git\n%s/.git' "$d" "$d")" ] || exit 5
fi
if [ "$F" != worktree ]; then
  g config -z --includes --name-only --get-regexp '^filter\..*\.(clean|smudge|process)$' >"$T/f" 2>/dev/null
  [ "$?" -le 1 ] || exit 5
  tr '\0' '\n' <"$T/f" >"$T/l" && sed 's/^filter\.//; s/\.[^.]*$//' "$T/l" >"$T/n" && sort -u "$T/n" >"$T/d" || exit 5
  while IFS= read -r d; do
    case $d in ''|*[!A-Za-z0-9_.-]*) exit 5 ;; esac
    X="$X -c filter.$d.clean= -c filter.$d.smudge= -c filter.$d.process= -c filter.$d.required=false"
  done <"$T/d"
  g ls-files -s -z >"$T/f" 2>/dev/null || exit 5
  tr '\n\0' '\001\n' <"$T/f" >"$T/l" && sed -n "s/^160000 [^$(printf '\t')]*$(printf '\t')//p" "$T/l" >"$T/d" || exit 5
  while IFS= read -r d; do
    case $d in *"$(printf '\001')"*) exit 5 ;; esac
    if [ -e "$W/$d/.git" ] || [ -L "$W/$d/.git" ]; then exit 5; fi
  done <"$T/d"
  S=--ignore-submodules=dirty
fi
`;

/** A worktree file larger than this is an unreadable path, like the per-call cap. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;

function preamble(configArgs: readonly string[]): string {
  const config = configArgs.map(posixQuote).join(' ');
  return String.raw`W=$1; MODE=$2; F=$5
T=$(mktemp -d) || exit 3
trap 'rm -rf "$T"' EXIT
g() { env ${NO_FETCH_GIT_ENV_VARS.join(' ')} GIT_NO_REPLACE_OBJECTS=1 GIT_GRAFT_FILE=${posixQuote(GRAFT_NEVER)} git --no-replace-objects -C "$W" ${config} $X "$@" </dev/null; }
gi() { env ${NO_FETCH_GIT_ENV_VARS.join(' ')} GIT_NO_REPLACE_OBJECTS=1 GIT_GRAFT_FILE=${posixQuote(GRAFT_NEVER)} git --no-replace-objects -C "$W" ${config} $X "$@"; }
emit() { sz=$(wc -c < "$3") || exit 4; sz=$((sz + 0)); base64 < "$3" > "$T/e1" || exit 4; tr -d '\n' < "$T/e1" > "$T/e2" || exit 4; printf '%s %s %s ' "$1" "$2" "$sz" || exit 4; cat "$T/e2" || exit 4; printf '\n' || exit 4; }
${OWN_REPOSITORY}`;
}

/**
 * Round 1: `$1` worktree, `$2` mode (`trusted`|`off`), `$3` diff revision
 * (the base commit, or `HEAD`), `$4` the base commit (trusted mode only),
 * `$5` the recorded form of the folder (`worktree`, `own`, or `-`).
 * Records: `BT <tree id|->`, then `<TAG> <rc> - <bytes> <b64>` for the status, the
 * name-status against the revision, the cached name-status and the two
 * config key lists, then `END`.
 */
export function roundOneScript(configArgs: readonly string[]): string {
  return (
    preamble(configArgs) +
    String.raw`REV=$3; BASE=$4
BT=-
if [ "$MODE" = trusted ]; then
  ty=$(g cat-file -t "$BASE" 2>/dev/null)
  if [ "$ty" = commit ] && g merge-base --is-ancestor "$BASE" HEAD >/dev/null 2>&1 && g cat-file commit "$BASE" >"$T/c" 2>/dev/null; then
    h=$(gi hash-object --no-filters -t commit --stdin <"$T/c" 2>/dev/null)
    tl=$(head -n 1 "$T/c")
    tid=$(printf '%s' "$tl" | sed -n 's/^tree \([0-9a-f]\{40,64\}\)$/\1/p')
    if [ "$h" = "$BASE" ] && [ -n "$tid" ] && iconv -f UTF-8 -t UTF-8 <"$T/c" >/dev/null 2>&1; then BT=$tid; fi
  fi
fi
printf 'BT %s\n' "$BT"
g status --porcelain=v1 -z --untracked-files=all $S >"$T/o" 2>/dev/null; emit ST "$? -" "$T/o"
g diff --no-color --no-renames --name-status -z --src-prefix=a/ --dst-prefix=b/ $S "$REV" >"$T/o" 2>/dev/null; emit NS "$? -" "$T/o"
g diff --cached --no-color --no-renames --name-status -z >"$T/o" 2>/dev/null; emit CN "$? -" "$T/o"
g config -z --local --includes --name-only --list >"$T/o" 2>/dev/null; emit CL "$? -" "$T/o"
g config -z --worktree --includes --name-only --list >"$T/o" 2>/dev/null; emit CW "$? -" "$T/o"
printf 'END\n'
exit 0
`
  );
}

/**
 * Round 2: `$1` worktree, `$2` mode, `$3` base commit, `$4` verified base
 * tree id or `-`, `$5` as in round 1; stdin is one `<flags>TAB<path>` line per path (flag `w`:
 * read the worktree copy, `i`: read the index blob and the base blob).
 * Records, keyed by the 1-based line number n:
 * `W n <link 0|1> <read rc> <b64>`, `I n <probe rc> <read rc> <b64>`,
 * `B n <probe rc> <verified 0|1> <b64>`, then `END`.
 */
export function roundTwoScript(configArgs: readonly string[]): string {
  return (
    preamble(configArgs) +
    String.raw`BASE=$3; BT=$4
cat > "$T/paths" || exit 4
vtree() {
  tf="$T/t.$1"
  [ -e "$tf.ok" ] && return 0
  [ -e "$tf.bad" ] && return 1
  if g ls-tree -z "$1" >"$tf.z" 2>/dev/null \
    && [ "$(gi mktree -z --missing <"$tf.z" 2>/dev/null)" = "$1" ] \
    && iconv -f UTF-8 -t UTF-8 <"$tf.z" >/dev/null 2>&1 \
    && [ "$(tr -cd '\n' <"$tf.z" | wc -c)" -eq 0 ]; then
    tr '\0' '\n' <"$tf.z" >"$tf.l" && : >"$tf.ok" && return 0
  fi
  : >"$tf.bad"; return 1
}
lookup() {
  NAME=$2 awk 'BEGIN { n = ENVIRON["NAME"]; r = 1 }
    { i = index($0, "\t"); if (i < 1) { bad = 1; exit } m = substr($0, 1, i - 1); k = split(m, a, / /); if (k != 3) { bad = 1; exit }
      if (substr($0, i + 1) == n) { print a[1], a[3]; r = 0 } }
    END { if (bad) exit 2; exit r }' "$T/t.$1.l"
}
vbase() {
  [ "$BT" = - ] && return 1
  id=$BT
  oldifs=$IFS; IFS=/; set -f; set -- $1; IFS=$oldifs; set +f
  cnt=$#; idx=0
  for c in "$@"; do
    idx=$((idx + 1))
    vtree "$id" || return 1
    ent=$(lookup "$id" "$c") || return 1
    mode=$(printf '%s' "$ent" | cut -d' ' -f1); eid=$(printf '%s' "$ent" | cut -d' ' -f2)
    if [ "$idx" -eq "$cnt" ]; then
      case $mode in 100644|100755) ;; *) return 1 ;; esac
      g cat-file blob "$eid" >"$T/bb" 2>/dev/null || return 1
      [ "$(gi hash-object --no-filters -t blob --stdin <"$T/bb" 2>/dev/null)" = "$eid" ] || return 1
      iconv -f UTF-8 -t UTF-8 <"$T/bb" >/dev/null 2>&1 || return 1
      return 0
    fi
    [ "$mode" = 040000 ] || return 1
    id=$eid
  done
  return 1
}
n=0
while IFS="$(printf '\t')" read -r fl p <&3; do
  n=$((n + 1)); f="$W/$p"
  case $fl in *w*)
    if [ -L "$f" ]; then
      lk=1; readlink -- "$f" >"$T/w" 2>/dev/null; rc=$?
    elif [ -f "$f" ]; then
      lk=0; fsz=$(wc -c <"$f" 2>/dev/null | tr -d ' ')
      if [ -n "$fsz" ] && [ "$fsz" -le ${MAX_FILE_BYTES} ]; then cat -- "$f" >"$T/w" 2>/dev/null; rc=$?; else rc=1; fi
    else
      lk=0; rc=2
    fi
    [ "$rc" -eq 0 ] || : >"$T/w"
    emit W "$n $lk $rc" "$T/w" ;;
  esac
  case $fl in *i*)
    g cat-file -e ":0:$p" >/dev/null 2>&1; ip=$?
    ir=-
    if [ "$ip" -eq 0 ]; then g cat-file blob ":0:$p" >"$T/i" 2>/dev/null; ir=$?; else : >"$T/i"; fi
    emit I "$n $ip $ir" "$T/i"
    if [ "$MODE" = trusted ]; then
      g cat-file -e "$BASE:$p" >/dev/null 2>&1; bp=$?
      bv=1
      if [ "$bp" -eq 0 ] && vbase "$p"; then bv=0; else : >"$T/bb"; fi
      emit B "$n $bp $bv" "$T/bb"
    fi ;;
  esac
done 3<"$T/paths"
printf 'END\n'
exit 0
`
  );
}

/** One decoded record: its numeric fields and the decoded payload. */
export interface BatchRecord {
  readonly tag: string;
  readonly fields: readonly string[];
  readonly payload: Buffer;
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const FIELD_PATTERN = /^(?:-|[0-9]{1,12})$/;
const TREE_ID_PATTERN = /^[0-9a-f]{40,64}$/;

/**
 * Strict codec for one round's stdout. Every line is `TAG field... b64` (or
 * `BT <id|->`, `END`); the stream must end with `END`. Returns null on any
 * malformed, unknown or truncated line: the caller fails closed.
 */
export function parseBatchOutput(
  stdout: string,
  allowedTags: ReadonlySet<string>,
  fieldCounts: Readonly<Record<string, number>>,
): BatchRecord[] | null {
  const lines = stdout.split('\n');
  if (lines.pop() !== '') return null;
  const records: BatchRecord[] = [];
  let ended = false;
  for (const line of lines) {
    if (ended) return null;
    if (line === 'END') {
      ended = true;
      continue;
    }
    const parts = line.split(' ');
    const tag = parts[0];
    if (!allowedTags.has(tag)) return null;
    if (tag === 'BT') {
      if (parts.length !== 2) return null;
      if (parts[1] !== '-' && !TREE_ID_PATTERN.test(parts[1])) return null;
      records.push({ tag, fields: [parts[1]], payload: Buffer.alloc(0) });
      continue;
    }
    const count = fieldCounts[tag];
    if (count === undefined || parts.length !== count + 2) return null;
    const fields = parts.slice(1, 1 + count);
    const encoded = parts[1 + count];
    if (!fields.every((field) => FIELD_PATTERN.test(field))) return null;
    if (encoded.length % 4 !== 0 || !BASE64_PATTERN.test(encoded)) return null;
    const payload = Buffer.from(encoded, 'base64');
    // The last field is the raw byte count measured remotely: a short, empty
    // or otherwise damaged payload (an encoder that died) never matches it.
    if (fields[count - 1] === '-' || payload.length !== Number(fields[count - 1])) return null;
    records.push({ tag, fields, payload });
  }
  return ended ? records : null;
}

export const ROUND_ONE_TAGS: ReadonlySet<string> = new Set(['BT', 'ST', 'NS', 'CN', 'CL', 'CW']);
export const ROUND_ONE_FIELD_COUNTS: Readonly<Record<string, number>> = { ST: 3, NS: 3, CN: 3, CL: 3, CW: 3 };
export const ROUND_TWO_TAGS: ReadonlySet<string> = new Set(['W', 'I', 'B']);
export const ROUND_TWO_FIELD_COUNTS: Readonly<Record<string, number>> = { W: 4, I: 4, B: 4 };

/** The wall-clock budgets of the two rounds (a hard cap, never unbounded). */
export const ROUND_ONE_TIMEOUT_MS = 120_000;
export const ROUND_TWO_TIMEOUT_MS = 300_000;
/** Captured-output cap of one round: overrunning it is an error, never a truncation. */
export const ROUND_MAX_BUFFER_BYTES = 384 * 1024 * 1024;
