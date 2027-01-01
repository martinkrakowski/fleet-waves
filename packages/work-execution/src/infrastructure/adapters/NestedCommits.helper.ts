/**
 * Nested repositories with commits that are on no remote branch and no tag.
 *
 * Removing a worktree deletes the repositories nested in it, ignored folders
 * included, and their commits with it. This probe finds the nested
 * repositories of one worktree and answers whether one of them holds a
 * commit that is on no remote branch and no tag.
 *
 * The probe is one command on the host: a fixed script that searches the
 * worktree for nested `.git` folders and asks git about each of them. The
 * script prints one word per repository it read — `own` when the repository
 * names a commit of its own, `unread` when git could not read it — and never
 * a path or an id. A repository that names no commit of its own prints
 * nothing at all.
 *
 * The output is decoded once, here, against the closed list of those two
 * words, and every later read uses the decoded answer.
 *
 * Everything uncertain is `unknown`, and `unknown` keeps the worktree: a
 * failed, timed out or unanswered probe, a repository git could not read, a
 * word outside the closed list, output over the byte limit, more
 * repositories than the cap, and a search that could not read a folder. The
 * probe removes, fetches and pushes nothing.
 */

import {
  AS_RECORDED_GIT_ENV_VARS,
  CLONE_GIT_CONFIG_PINS,
  CLONE_LOCAL_GIT_ENV_VARS,
} from './GitClonePinning.helper.js';

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';

/** What the probe found: a nested repository with a commit of its own, or nothing, or an uncertainty. */
export type NestedCommitsAnswer = 'none' | 'present' | 'unknown';

/** How many nested repositories one probe reads. More than that is an uncertainty, never an answer. */
const MAX_REPOSITORIES = 200;

/** How many bytes of probe output one answer is decoded from. More than that is an uncertainty. */
const MAX_OUTPUT_BYTES = 64 * 1024;

/** Wall-clock budget of the probe. */
const PROBE_TIMEOUT_MS = 60 * 1000;

/**
 * The fixed probe script. `$1` is the worktree and the rest is the pinned git
 * prefix; a path never travels inside the script.
 *
 * The search finds the nested `.git` folders. The folder of the worktree
 * itself is left out: it is one level down, and the commits of a lane that is
 * a repository of its own are read elsewhere. A folder that holds no `HEAD`
 * file and no `objects` folder is not a repository and is left out as well, as
 * is a linked worktree and a submodule, whose `.git` is a file and not a
 * folder. A folder the search cannot read is unread, never absent. The search
 * hands each path to the reader as an argument, so a path holding a newline is
 * never split.
 *
 * The cap counts the folders the search found. A first search counts them and
 * stops at the cap before the reader is started, so a tree with more folders
 * than the cap allows cannot spend the probe's timeout on repository reads.
 * The refusal is a non-zero exit, which the caller reads as an uncertainty.
 *
 * A symbolic HEAD is read only when its branch target resolves to a commit.
 * An empty repository has an unborn branch and is quiet; a missing or
 * malformed target in a repository that still holds objects is unread.
 */
const NESTED_COMMITS_SCRIPT = String.raw`root=$1
shift
# Count first. The marker carries no path, and the pipe closes at the cap.
find "$root" -mindepth 2 -type d -name .git -prune -printf 'fleet-nested-repository\n' 2>&1 |
awk '
$0 == "fleet-nested-repository" {
  count += 1
  if (count > ${String(MAX_REPOSITORIES)}) {
    exit 3
  }
  next
}
{ exit 4 }
'
count_rc=$?
[ "$count_rc" -eq 0 ] || exit "$count_rc"
records=$(find "$root" -mindepth 2 -type d -name .git -prune -exec sh -c '
d=$1
shift
[ -r "$d" ] && [ -x "$d" ] || { printf "unread\n"; exit 0; }
[ -f "$d/HEAD" ] && [ -d "$d/objects" ] || { printf "skip\n"; exit 0; }
ref=$("$@" --git-dir="$d" symbolic-ref -q HEAD 2>/dev/null)
rc=$?
if [ "$rc" -eq 0 ]; then
  case "$ref" in
    refs/heads/?*) ;;
    *) printf "unread\n"; exit 0 ;;
  esac
  if ! "$@" --git-dir="$d" rev-parse --verify -q "HEAD^{commit}" >/dev/null 2>&1; then
    # Only a truly empty object store makes an unborn branch quiet.
    counts=$("$@" --git-dir="$d" count-objects -v 2>/dev/null) || { printf "unread\n"; exit 0; }
    summary=$(printf "%s\n" "$counts" | awk '\''
      $1 == "count:" { count = $2 }
      $1 == "in-pack:" { packed = $2 }
      $1 == "packs:" { packs = $2 }
      $1 == "garbage:" { garbage = $2 }
      END { print count ":" packed ":" packs ":" garbage }
    '\'')
    if [ "$summary" = "0:0:0:0" ]; then
      printf "quiet\n"
    else
      printf "unread\n"
    fi
    exit 0
  fi
elif [ "$rc" -ne 1 ]; then
  printf "unread\n"; exit 0
else
  "$@" --git-dir="$d" rev-parse --verify -q HEAD >/dev/null 2>&1 || { printf "unread\n"; exit 0; }
fi
out=$("$@" --git-dir="$d" rev-list -n 1 --ignore-missing HEAD --all --not --remotes --tags FETCH_HEAD 2>/dev/null) || { printf "unread\n"; exit 0; }
if [ -n "$out" ]; then
  printf "own\n"
else
  printf "quiet\n"
fi
' fleet-nested-reader {} "$@" \;) || exit 1
count=0
own=0
unread=0
oldifs=$IFS
IFS='
'
for record in $records; do
  count=$((count + 1))
  [ "$count" -le ${String(MAX_REPOSITORIES)} ] || exit 3
  case "$record" in
    own) own=1 ;;
    unread) unread=1 ;;
    skip|quiet) ;;
    *) exit 1 ;;
  esac
done
IFS=$oldifs
if [ "$own" -eq 1 ]; then
  printf 'own\n'
elif [ "$unread" -eq 1 ]; then
  printf 'unread\n'
fi
exit 0
`;

/**
 * The pinned git prefix of the probe: the clone pins of the start path, no
 * optional locks and `protocol.allow=never`. The probe runs no hook, fetches
 * nothing and reaches no network.
 */
const NESTED_GIT_PREFIX = [
  'env',
  ...CLONE_LOCAL_GIT_ENV_VARS,
  ...AS_RECORDED_GIT_ENV_VARS,
  'git',
  '--no-optional-locks',
  ...CLONE_GIT_CONFIG_PINS,
  '-c',
  'protocol.allow=never',
] as const;

/** The full argv of one probe. */
function nestedCommitsProbeArgv(worktreePath: string): string[] {
  return ['sh', '-c', NESTED_COMMITS_SCRIPT, 'fleet-nested-commits', worktreePath, ...NESTED_GIT_PREFIX];
}

/**
 * Decode the probe output once, at the boundary, against the closed list
 * `own` and `unread`: one word per line, and an empty output is no
 * repository at all.
 *
 * Every refusal is the `unknown` answer and nothing throws:
 *
 * - bounded bytes: an output over the byte limit is refused before it is
 *   parsed;
 * - schema validation: a line that is not a word of the closed list, an
 *   empty line where a word is missing, the text `null` and any other wrong
 *   shape are refused;
 * - exact keys: a word outside the closed list is refused;
 * - reserved keys: `__proto__`, `constructor` and `prototype` are words
 *   outside the closed list, so they are refused as such;
 * - an array-like object where an array is declared: a line that holds a
 *   list of words instead of the one word is refused.
 *
 * The output is parsed text, so it holds no accessor and no trap.
 */
export function decodeNestedCommitsOutput(raw: string): NestedCommitsAnswer {
  if (Buffer.byteLength(raw, 'utf8') > MAX_OUTPUT_BYTES) {
    return 'unknown';
  }
  const lines = raw.split('\n');
  if (lines.at(-1) === '') {
    lines.pop();
  }
  // The host reported more repositories than the cap allows.
  if (lines.length > MAX_REPOSITORIES) {
    return 'unknown';
  }
  let own = false;
  for (const line of lines) {
    if (line === 'own') {
      own = true;
      continue;
    }
    if (line !== 'unread') {
      return 'unknown';
    }
  }
  if (own) {
    return 'present';
  }
  return lines.length === 0 ? 'none' : 'unknown';
}

/**
 * Whether a nested repository of the worktree holds a commit that is on no
 * remote branch and no tag: `present`, `none`, or `unknown` when anything
 * about the answer is uncertain. An uncertain answer keeps the worktree.
 */
export async function readNestedCommits(
  executor: CommandExecutorPort,
  worktreePath: string,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<NestedCommitsAnswer> {
  try {
    const run = await executor.run(nestedCommitsProbeArgv(worktreePath), {
      timeoutMs,
      maxBufferBytes: MAX_OUTPUT_BYTES,
    });
    if (run.exitCode === null || run.error !== undefined || run.exitCode !== 0) {
      return 'unknown';
    }
    return decodeNestedCommitsOutput(run.stdout);
  } catch {
    return 'unknown';
  }
}
