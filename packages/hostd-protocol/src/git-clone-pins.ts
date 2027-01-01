/**
 * The git settings and configuration rules shared by every reader of a lane
 * worktree: the platform over ssh and the host agent. Pure data and parsing;
 * each caller runs git itself.
 */

/** Applied to every start-path git call. */
export const CLONE_GIT_CONFIG_PINS = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.sshCommand=ssh',
  // A folder that only looks like a repository is not read as one; git reads
  // this setting from the command line, never from a repository.
  '-c', 'safe.bareRepository=explicit',
  // `log`, `show` and `reflog show` give the fields asked for and start no
  // signature program, whatever the repository's own display setting says.
  '-c', 'log.showSignature=false',
] as const;

/** Environment of the local calls: config, rev-parse, cat-file, status, worktree. */
export const CLONE_LOCAL_GIT_ENV_VARS = [
  'GIT_ALLOW_PROTOCOL=none',
  'GIT_NO_LAZY_FETCH=1',
  'GIT_TERMINAL_PROMPT=0',
] as const;

/**
 * The helper-key set of `scripts/lane-diff-check.sh` (`HELPER_KEYS`), verbatim.
 * A test compares the two strings.
 */
export const CLONE_HELPER_KEYS_SOURCE =
  '^core\\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand)$|^diff\\.external$|^diff\\..+\\.(command|textconv)$|^merge\\..+\\.driver$|^credential\\.helper$|^credential\\..+\\.helper$|^gpg\\.program$|^gpg\\..+\\.program$|^sequence\\.editor$|^uploadpack\\.packobjectshook$|^remote\\..+\\.(uploadpack|receivepack)$|^pager\\..+$|^url\\..+\\.(insteadof|pushinsteadof)$|^include\\.path$|^includeif\\..+\\.path$';

/**
 * Configuration keys (lowercased names, case-insensitive match, dot matches
 * every character including line breaks, each pattern anchored) a start-path clone must not carry: each can make git run a
 * command, reach somewhere other than the recorded remote, or read another
 * folder than the one asked for.
 */
export const CLONE_UNTRUSTED_CONFIG_KEY_PATTERNS: readonly RegExp[] = [
  new RegExp(CLONE_HELPER_KEYS_SOURCE, 'is'),
  /^extensions\.worktreeconfig$/is,
  /^gc\.recentobjectshook$/is,
  /^fetch\.bundleuri$/is,
  /^http\..*$/is,
  /^remote\..+\.promisor$/is,
  /^filter\..*\.(clean|smudge|process)$/is,
  /^submodule\..+\.update$/is,
  /^remote\..+\.(proxy|vcs)$/is,
  /^protocol\..*\.allow$/is,
  /^core\.worktree$/is,
];

/** Most keys one refusal reports. */
const MAX_REPORTED_KEYS = 16;

/** A key name masked for reporting: the middle of a three-part key is lane-chosen text. */
function maskKey(key: string): string {
  const lower = key.toLowerCase();
  if (lower.startsWith('pager.')) {
    return 'pager.<cmd>';
  }
  const first = lower.indexOf('.');
  const last = lower.lastIndexOf('.');
  if (first !== -1 && last !== first) {
    return `${lower.slice(0, first)}.<sub>.${lower.slice(last + 1)}`;
  }
  return lower;
}

/**
 * Untrusted keys among NUL-delimited key names: masked, lowercased,
 * deduplicated, at most 16, never a value.
 */
export function findUntrustedCloneConfigKeys(configNamesStdout: string, extraPatterns: readonly RegExp[] = []): string[] {
  const found = new Set<string>();
  for (const key of configNamesStdout.split('\0')) {
    if (key === '') {
      continue;
    }
    if (
      CLONE_UNTRUSTED_CONFIG_KEY_PATTERNS.some((pattern) => pattern.test(key)) ||
      extraPatterns.some((pattern) => pattern.test(key))
    ) {
      found.add(maskKey(key));
      if (found.size >= MAX_REPORTED_KEYS) {
        break;
      }
    }
  }
  return [...found];
}

/** Arguments of the read of a clone's own configuration, by key name only. */
export const CLONE_CONFIG_NAMES_GIT_ARGS = ['config', '-z', '--local', '--includes', '--name-only', '--list'] as const;

/** Arguments of the index listing `gitlinkPaths` reads. */
export const INDEX_ENTRIES_GIT_ARGS = ['ls-files', '-z', '--stage'] as const;

/** Cap on the captured index listing. */
export const INDEX_ENTRIES_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/**
 * Status option of every status that decides whether a worktree is clean: git
 * starts no second status inside a nested repository.
 */
export const STATUS_NESTED_GIT_ARG = '--ignore-submodules=dirty';

/**
 * Number of the rules `worktree.inspect` answers under. A request names it, so
 * an agent with other rules refuses the request instead of answering it. Raise
 * it when an inspection rule of this file changes.
 */
export const INSPECTION_RULES_VERSION = 2;

/**
 * Arguments of the status an inspection reads. Git never starts a second
 * status inside a nested repository, which has a configuration of its own; an
 * inspection refuses a worktree that has one checked out (`gitlinkPaths`).
 */
export const INSPECTION_STATUS_GIT_ARGS = [
  '--no-optional-locks', 'status', '--porcelain=v1', '-uall', STATUS_NESTED_GIT_ARG,
] as const;

/**
 * Paths of the nested repositories recorded in the index, from the output of
 * `INDEX_ENTRIES_GIT_ARGS`. Null when an entry cannot be read exactly, which a
 * caller treats as an unreadable worktree.
 */
export function gitlinkPaths(indexEntriesStdout: string): string[] | null {
  if (indexEntriesStdout === '') {
    return [];
  }
  if (!indexEntriesStdout.endsWith('\0')) {
    return null;
  }
  const paths = new Set<string>();
  for (const entry of indexEntriesStdout.slice(0, -1).split('\0')) {
    const parsed = /^(\d{6}) [0-9a-f]+ [0-3]\t(.+)$/s.exec(entry);
    if (parsed === null) {
      return null;
    }
    const [, mode, path = ''] = parsed;
    if (mode !== '160000') {
      continue;
    }
    // A path that is not UTF-8 was not decoded exactly and cannot be looked up.
    if (path.includes('\uFFFD')) {
      return null;
    }
    paths.add(path);
  }
  return [...paths];
}
