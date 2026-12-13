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
 * and an `origin` URL rewritten after the check.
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

/**
 * One git call that reaches the remote, pinned. A `push` runs the fixed
 * receive-pack, no hooks, no submodule recursion, no tags pushed along and no signed push; the caller passes the
 * literal remote `origin` and one refspec as the trailing arguments.
 */
export function pinnedRemoteGitArgv(
  repoPath: string,
  subcommand: 'fetch' | 'ls-remote' | 'push',
  trailingArgs: readonly string[],
): string[] {
  return [
    'env', ...CLONE_REMOTE_GIT_ENV_VARS,
    'git', '-C', repoPath, ...CLONE_GIT_CONFIG_PINS,
    subcommand,
    ...(subcommand === 'push'
      ? ['--receive-pack=git-receive-pack', '--no-verify', '--no-recurse-submodules', '--no-follow-tags', '--no-signed']
      : ['--upload-pack=git-upload-pack']),
    ...(subcommand === 'fetch' ? ['--no-auto-maintenance', '--no-recurse-submodules'] : []),
    ...trailingArgs,
  ];
}

/**
 * Extra configuration keys a PUSH refuses, on top of the clone's untrusted set:
 * a push target, push refspec, mirror setting or push option the clone carries
 * could redirect or widen the one fixed refspec a release pushes.
 */
export const CLONE_UNTRUSTED_PUSH_CONFIG_KEY_PATTERNS: readonly RegExp[] = [
  /^remote\..+\.(pushurl|push|mirror)$/is,
  /^push\.pushoption$/is,
];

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

export type CloneConfigCheck =
  | { readonly outcome: 'trusted' }
  | { readonly outcome: 'refused'; readonly reason: 'clone-config-untrusted'; readonly keys: string[] }
  | { readonly outcome: 'unknown' };

/** Ports that are implied by the scheme and therefore left out of the canonical form. */
const DEFAULT_PORTS: Readonly<Record<string, string>> = { https: '443', ssh: '22' };

function trimRepositoryPath(path: string): string {
  let trimmed = path;
  for (;;) {
    const next = trimmed.replace(/\/$/, '').replace(/\.git$/, '');
    if (next === trimmed) {
      return trimmed;
    }
    trimmed = next;
  }
}

function canonicalRemote(host: string, port: string, path: string): string | null {
  const trimmed = trimRepositoryPath(path.replace(/^\/+/, ''));
  if (host === '' || host.startsWith('-') || trimmed === '') {
    return null;
  }
  return `${host.toLowerCase()}${port === '' ? '' : `:${port}`}/${trimmed}`;
}

function canonicalLocal(path: string): string | null {
  const trimmed = trimRepositoryPath(path);
  return trimmed.startsWith('/') && trimmed.length > 1 ? `file:${trimmed}` : null;
}

/**
 * Canonical form of a repository address, for equality only: `<host>[:port]/<path>`
 * for https, ssh and `[user@]host:path`, or `file:<path>` for a `file://` URL
 * or an absolute path. Anything else is null.
 */
export function normaliseRepositoryUrl(raw: string): string | null {
  if (/[\s\0?#]/.test(raw)) {
    return null;
  }
  if (raw.startsWith('/')) {
    return canonicalLocal(raw);
  }
  if (raw.startsWith('file://')) {
    return canonicalLocal(raw.slice('file://'.length));
  }
  const url = /^(https|ssh):\/\/(?:[^/@]*@)?(\[[^\]/]*\]|[^/:@[\]]*)(?::(\d*))?(\/.*)?$/.exec(raw);
  if (url !== null) {
    const [, scheme = '', host = '', port = '', path = ''] = url;
    return canonicalRemote(host, port === DEFAULT_PORTS[scheme] ? '' : port, path);
  }
  // `host:path`; a second colon directly after the first is a remote helper (`ext::`).
  const scp = /^(?:[^/@:]+@)?(\[[^\]/]*\]|[^/:@[\]]+):(?!:)(.*)$/.exec(raw);
  if (scp === null || raw.includes('://')) {
    return null;
  }
  const [, host = '', path = ''] = scp;
  return canonicalRemote(host, '', path);
}

const ORIGIN_URL_KEY = 'remote.origin.url';

const ORIGIN_URL_REFUSED: CloneConfigCheck = {
  outcome: 'refused',
  reason: 'clone-config-untrusted',
  keys: [ORIGIN_URL_KEY],
};

/**
 * Compare the clone's single `origin` URL with the expected repository. The
 * URL values stay inside this function: no answer carries them.
 */
async function checkOriginUrl(
  executor: CommandExecutorPort,
  clonePath: string,
  timeoutMs: number,
  expectedRepository: string,
): Promise<CloneConfigCheck> {
  const run = await executor.run(
    pinnedLocalGitArgv(clonePath, ['config', '-z', '--local', '--includes', '--get-all', ORIGIN_URL_KEY]),
    { timeoutMs, maxBufferBytes: CONFIG_READ_MAX_BUFFER_BYTES },
  );
  if (run.errorCode === 'max-buffer') {
    return ORIGIN_URL_REFUSED;
  }
  if (run.exitCode === null || run.error !== undefined) {
    return { outcome: 'unknown' };
  }
  // Exit 1: the key is not configured.
  if (run.exitCode === 1) {
    return ORIGIN_URL_REFUSED;
  }
  if (run.exitCode !== 0) {
    return { outcome: 'unknown' };
  }
  const urls = run.stdout.replace(/\0$/, '').split('\0');
  const expected = normaliseRepositoryUrl(expectedRepository);
  return urls.length === 1 && expected !== null && normaliseRepositoryUrl(urls[0]!) === expected
    ? { outcome: 'trusted' }
    : ORIGIN_URL_REFUSED;
}

/**
 * Read the clone's own configuration (names only) and report whether any key
 * is untrusted. With an expected repository, also require the clone's `origin`
 * URL to name it. An overrun refuses; a failed or unanswered read is unknown.
 */
export async function checkCloneConfigTrusted(
  executor: CommandExecutorPort,
  clonePath: string,
  timeoutMs: number,
  expectedRepository?: string,
  extraKeyPatterns: readonly RegExp[] = [],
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
    const keys = findUntrustedCloneConfigKeys(run.stdout, extraKeyPatterns);
    if (keys.length > 0) {
      return { outcome: 'refused', reason: 'clone-config-untrusted', keys };
    }
    return expectedRepository === undefined
      ? { outcome: 'trusted' }
      : await checkOriginUrl(executor, clonePath, timeoutMs, expectedRepository);
  } catch {
    return { outcome: 'unknown' };
  }
}
