/**
 * Nested repositories with commits that are on no remote branch.
 *
 * Removing a worktree deletes the repositories nested in it, ignored folders
 * included, and their commits with it. This probe is one fixed command on the
 * host: it searches the worktree for nested repositories and prints one word
 * for each that may hold something: `own` when a commit is on no remote
 * branch, no tag and was not fetched, `unread` for every doubt. It never
 * prints a path or an id, and it removes, fetches and pushes nothing.
 *
 * The answer is `none` only when every nested repository is proven to hold no
 * commit of its own. Everything uncertain is `unknown`, and `unknown` keeps
 * the worktree: a failed, timed out or unanswered probe, a folder that could
 * not be read, a layout the probe does not understand, and more repositories
 * than the cap.
 *
 * Not covered: edits and staged files that are in no commit, and a remote
 * branch that is recorded here but no longer exists on the remote.
 */

import * as path from 'node:path';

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
 * The fixed search. `$1` is the worktree, `$2` the reader below and the rest
 * is the pinned git prefix; a path never travels inside a script.
 *
 * A candidate is every entry named `.git` except the worktree's own, and every
 * folder that holds `HEAD` beside `objects` (a bare repository, or the git
 * folder of a submodule). Nothing is pruned, so git folders inside another git
 * folder are found too. Symbolic links are not followed.
 *
 * The first search only counts and stops at the cap, before any repository is
 * read. In the second one `find` itself prints `unread` whenever the reader
 * does not end with exit 0, so a reader that fails or is stopped is never read
 * as silence, and its own exit tells of a folder it could not read.
 */
const SEARCH_SCRIPT = String.raw`unset GIT_DIR GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_SHALLOW_FILE GIT_NAMESPACE
cd -P -- "$1" || exit 1
reader=$2
shift 2
search() {
  find . \( -name .git ! -path ./.git -o -name HEAD ! -path '*/.git/HEAD' \
    -exec sh -c 'd=${'$'}{1%/*}; [ -e "$d/objects" ] || [ -L "$d/objects" ]' fleet-nested-shape {} \; \) "$@"
}
search -printf 'found\n' | awk '++count > ${String(MAX_REPOSITORIES)} { exit 3 }' || exit
search \( -exec sh -c "$reader" fleet-nested-reader {} "$@" \; -o -printf 'unread\n' \)
`;

/**
 * Reads one candidate (`$1`; the rest is the git prefix). Exit 0 in silence is
 * the proof that it holds no commit of its own; any other exit is a doubt.
 *
 * The proof does not depend on what names a commit. It lists every commit in
 * the object store, so branches, tags, a detached HEAD, the stash, reflogs and
 * commits nothing names any more are all in the list, and it asks for each to
 * be reachable from a remote branch. Before that, the layout must be fully
 * understood: only real, readable files and folders, no lock, no borrowed
 * objects, no other worktrees, no stray object files, and no reference or
 * HEAD that git complains about. Messages of git are read together with its
 * output, because git only warns about a broken reference and exits with 0.
 *
 * A HEAD must name a branch, or be detached: a symbolic reference outside
 * `refs/heads/` is a doubt because a local commit on it can look published.
 * A local branch that is itself a symbolic reference is also a doubt because a commit made on it moves the reference it names.
 *
 * A HEAD without a commit is accepted only in a repository that holds nothing:
 * no object, no reference, no reflog.
 *
 * A commit that only a tag or a fetch explains may be local work too, since a
 * local tag looks the same as a fetched one; that is a doubt.
 */
const READER_SCRIPT = String.raw`d=$1
case "$d" in */HEAD) d=${'$'}{d%/HEAD} ;; esac
shift
nl='
'
[ ! -L "$d" ] && [ -d "$d" ] || exit 1
first=$(find "$d" -mindepth 1 -print -quit 2>&1) || exit 1
[ -n "$first" ] || exit 0
odd=$(find "$d" \( ! -readable -o -name '*.lock' -o ! -type d ! -type f \) -print -quit 2>&1) || exit 1
[ -z "$odd" ] || exit 1
for name in commondir worktrees objects/info/alternates; do
  [ ! -e "$d/$name" ] || exit 1
done
counts=$("$@" --git-dir="$d" count-objects -v 2>&1) || exit 1
case "$counts" in "count: "*) ;; *) exit 1 ;; esac
refs=$("$@" --git-dir="$d" for-each-ref --format='%(refname) %(symref)' 2>/dev/null) || exit 1
printf '%s\n' "$refs" | awk '
  $1 ~ /^refs\/heads\// && NF > 1 { exit 1 }
  $1 ~ /^refs\/remotes\// && NF > 1 && $2 !~ /^refs\/remotes\// { exit 1 }
' || exit 1
status=0
ref=$("$@" --git-dir="$d" symbolic-ref -q HEAD 2>&1) || status=$?
case "$status:$ref" in
  0:refs/heads/?*) ;;
  1:) ;;
  *) exit 1 ;;
esac
if ! "$@" --git-dir="$d" rev-parse --verify -q 'HEAD^{commit}' >/dev/null 2>&1; then
  case "$ref" in refs/heads/?*) ;; *) exit 1 ;; esac
  case "$counts" in "count: 0$nl"*"$nl"in-pack:\ 0"$nl"packs:\ 0"$nl"*) ;; *) exit 1 ;; esac
  [ ! -e "$d/logs" ] && [ ! -e "$d/packed-refs" ] || exit 1
  first=$(find "$d/refs" ! -type d -print -quit 2>&1) || exit 1
  [ -z "$first" ] || exit 1
  exit 0
fi
commits=$({
  "$@" --git-dir="$d" cat-file --batch-all-objects --batch-check='%(objecttype) %(objectname)' 2>&1 && echo end
} | awk '
  /^commit [0-9a-f]+$/ { print $2; next }
  /^(tree|blob|tag) [0-9a-f]+$/ { next }
  $0 == "end" { ended = 1; next }
  { ended = 0; exit }
  END { exit !ended }
') || exit 1
own=$(printf '%s\n' "$commits" |
  "$@" --git-dir="$d" rev-list -n 1 --stdin --all --reflog --not --remotes -- 2>&1) || exit 1
[ -n "$own" ] || exit 0
case "$own" in *[!0-9a-f]*) exit 1 ;; esac
own=$(printf '%s\n' "$commits" |
  "$@" --git-dir="$d" rev-list -n 1 --ignore-missing --stdin --not --remotes --tags FETCH_HEAD -- 2>/dev/null) || exit 1
[ -n "$own" ] || exit 1
echo own
`;

/**
 * The pinned git prefix of the probe: the clone pins of the start path, no
 * optional locks and `protocol.allow=never`. The probe runs no hook, fetches
 * nothing and reaches no network. Commits are read from the objects alone,
 * never from an index file beside them that could say something else.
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
  '-c',
  'core.commitGraph=false',
  '-c',
  'core.multiPackIndex=false',
] as const;

/** The full argv of one probe. */
function nestedCommitsProbeArgv(worktreePath: string): string[] {
  return ['sh', '-c', SEARCH_SCRIPT, 'fleet-nested-commits', worktreePath, READER_SCRIPT, ...NESTED_GIT_PREFIX];
}

/**
 * Decode the probe output once, at the boundary, against the closed list
 * `own` and `unread`: one word per line, and an empty output is no
 * repository with anything of its own.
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
 * Whether a nested repository of the worktree holds a commit that exists
 * nowhere else: `present`, `none` when it is proven that there is none, or
 * `unknown` when anything about the answer is uncertain. An uncertain answer keeps the worktree.
 *
 * An empty or relative path is refused before any command runs: in `sh`,
 * `cd -P -- ""` stays where the caller was.
 */
export async function readNestedCommits(
  executor: CommandExecutorPort,
  worktreePath: string,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<NestedCommitsAnswer> {
  if (!path.posix.isAbsolute(worktreePath)) {
    return 'unknown';
  }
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
