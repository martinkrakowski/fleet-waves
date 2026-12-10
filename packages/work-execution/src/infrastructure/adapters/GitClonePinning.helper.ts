/**
 * Git pins and clone-configuration validation for the lane-start path.
 *
 * Every git call the start path makes against a project's shared clone carries
 * the same `-c` overrides and a fixed environment, and the clone's own
 * repository configuration is read (key names only, never values) before the
 * first call so a configuration that could make git run a helper is refused.
 *
 * The `-c` pins hold whatever the configuration says at call time; the check
 * only detects untrusted keys before the call, and `.git/config` can change
 * afterwards. Not pinnable and therefore covered by detection only: checkout
 * filter drivers, `credential.helper`, `core.alternateRefsCommand`, `http.*`
 * and a rewritten `origin` URL.
 *
 * Precondition, measured on both lane hosts: the host-global `core.sshCommand`
 * is unset and `origin` is reached over ssh or https.
 */

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';

/** Applied to every start-path git call. */
export const CLONE_GIT_CONFIG_PINS = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.sshCommand=ssh',
] as const;

/** Environment of the local calls: config, rev-parse, cat-file, status, worktree. */
export const CLONE_LOCAL_GIT_ENV_VARS = [
  'GIT_ALLOW_PROTOCOL=none',
  'GIT_NO_LAZY_FETCH=1',
  'GIT_TERMINAL_PROMPT=0',
] as const;

/** Environment of the calls that reach the remote: fetch and ls-remote. */
export const CLONE_REMOTE_GIT_ENV_VARS = [
  'GIT_ALLOW_PROTOCOL=file:https:ssh',
  'GIT_NO_LAZY_FETCH=1',
  'GIT_TERMINAL_PROMPT=0',
] as const;

/** One local git call, pinned. */
export function pinnedLocalGitArgv(repoOrWorktreePath: string, gitArgs: readonly string[]): string[] {
  return [
    'env', ...CLONE_LOCAL_GIT_ENV_VARS,
    'git', '-C', repoOrWorktreePath, ...CLONE_GIT_CONFIG_PINS, ...gitArgs,
  ];
}

/** One git call that reaches the remote, pinned. */
export function pinnedRemoteGitArgv(
  repoPath: string,
  subcommand: 'fetch' | 'ls-remote',
  trailingArgs: readonly string[],
): string[] {
  return [
    'env', ...CLONE_REMOTE_GIT_ENV_VARS,
    'git', '-C', repoPath, ...CLONE_GIT_CONFIG_PINS,
    subcommand, '--upload-pack=git-upload-pack',
    ...(subcommand === 'fetch' ? ['--no-auto-maintenance', '--no-recurse-submodules'] : []),
    ...trailingArgs,
  ];
}

/**
 * The helper-key set of `scripts/lane-diff-check.sh` (`HELPER_KEYS`), verbatim.
 * A test compares the two strings.
 */
export const CLONE_HELPER_KEYS_SOURCE =
  '^core\\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand)$|^diff\\.external$|^diff\\..+\\.(command|textconv)$|^merge\\..+\\.driver$|^credential\\.helper$|^credential\\..+\\.helper$|^gpg\\.program$|^gpg\\..+\\.program$|^sequence\\.editor$|^uploadpack\\.packobjectshook$|^remote\\..+\\.(uploadpack|receivepack)$|^pager\\..+$|^url\\..+\\.(insteadof|pushinsteadof)$|^include\\.path$|^includeif\\..+\\.path$';

/**
 * Configuration keys (lowercased names, case-insensitive match, dot matches
 * every character including line breaks, each pattern anchored) a start-path clone must not carry: each can make git run a
 * command or reach somewhere other than the recorded remote.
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
];

/** Most keys one refusal reports. */
const MAX_REPORTED_KEYS = 16;

/** Cap on the captured configuration listing. */
const CONFIG_READ_MAX_BUFFER_BYTES = 1_048_576;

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
export function findUntrustedCloneConfigKeys(configNamesStdout: string): string[] {
  const found = new Set<string>();
  for (const key of configNamesStdout.split('\0')) {
    if (key === '') {
      continue;
    }
    if (CLONE_UNTRUSTED_CONFIG_KEY_PATTERNS.some((pattern) => pattern.test(key))) {
      found.add(maskKey(key));
      if (found.size >= MAX_REPORTED_KEYS) {
        break;
      }
    }
  }
  return [...found];
}

export type CloneConfigCheck =
  | { readonly outcome: 'trusted' }
  | { readonly outcome: 'refused'; readonly reason: 'clone-config-untrusted'; readonly keys: string[] }
  | { readonly outcome: 'unknown' };

/**
 * Read the clone's own configuration (names only) and report whether any key
 * is untrusted. An overrun refuses; a failed or unanswered read is unknown.
 */
export async function checkCloneConfigTrusted(
  executor: CommandExecutorPort,
  clonePath: string,
  timeoutMs: number,
): Promise<CloneConfigCheck> {
  try {
    const run = await executor.run(
      pinnedLocalGitArgv(clonePath, ['config', '-z', '--local', '--includes', '--name-only', '--list']),
      { timeoutMs, maxBufferBytes: CONFIG_READ_MAX_BUFFER_BYTES },
    );
    if (run.errorCode === 'max-buffer') {
      return { outcome: 'refused', reason: 'clone-config-untrusted', keys: ['unknown'] };
    }
    if (run.exitCode === null || run.error !== undefined || run.exitCode !== 0) {
      return { outcome: 'unknown' };
    }
    const keys = findUntrustedCloneConfigKeys(run.stdout);
    return keys.length > 0
      ? { outcome: 'refused', reason: 'clone-config-untrusted', keys }
      : { outcome: 'trusted' };
  } catch {
    return { outcome: 'unknown' };
  }
}
