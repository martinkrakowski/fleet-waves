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

import path from 'node:path';

import {
  CLONE_CONFIG_NAMES_GIT_ARGS,
  CLONE_GIT_CONFIG_PINS,
  CLONE_LOCAL_GIT_ENV_VARS,
  INDEX_ENTRIES_GIT_ARGS,
  INDEX_ENTRIES_MAX_BUFFER_BYTES,
  findUntrustedCloneConfigKeys,
  gitlinkPaths,
} from '@fleet/hostd-protocol';

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';

// The shared list lives with the host agent's protocol, so both sides use one.
export {
  CLONE_GIT_CONFIG_PINS,
  CLONE_HELPER_KEYS_SOURCE,
  CLONE_LOCAL_GIT_ENV_VARS,
  CLONE_UNTRUSTED_CONFIG_KEY_PATTERNS,
  STATUS_NESTED_GIT_ARG,
  findUntrustedCloneConfigKeys,
} from '@fleet/hostd-protocol';

/** Environment of the calls that reach the remote: fetch and ls-remote. */
export const CLONE_REMOTE_GIT_ENV_VARS = [
  'GIT_ALLOW_PROTOCOL=file:https:ssh',
  'GIT_NO_LAZY_FETCH=1',
  'GIT_TERMINAL_PROMPT=0',
] as const;

/** Git then fetches nothing: an object that is missing stays missing. */
export const NO_FETCH_GIT_ENV_VARS = ['GIT_NO_LAZY_FETCH=1', 'GIT_ALLOW_PROTOCOL=none'] as const;

/**
 * Git then reads every commit as it was recorded: no replace refs and no grafts, both of which live in the clone.
 * The path never exists; an existing file, even an empty one, makes every call print a hint. Only for a call that
 * says itself what it may fetch.
 */
export const AS_RECORDED_GIT_ENV_VARS = [
  'GIT_NO_REPLACE_OBJECTS=1',
  'GIT_GRAFT_FILE=/nonexistent/fleet-v2-no-grafts',
] as const;

/** Environment of every read of recorded objects: as they were recorded, and nothing is fetched for one that is missing. */
export const RECORDED_OBJECTS_GIT_ENV_VARS = [...NO_FETCH_GIT_ENV_VARS, ...AS_RECORDED_GIT_ENV_VARS] as const;

/** One local git call, pinned. */
export function pinnedLocalGitArgv(repoOrWorktreePath: string, gitArgs: readonly string[]): string[] {
  return [
    'env', ...CLONE_LOCAL_GIT_ENV_VARS, ...AS_RECORDED_GIT_ENV_VARS,
    'git', '-C', repoOrWorktreePath, ...CLONE_GIT_CONFIG_PINS, ...gitArgs,
  ];
}

/**
 * One local git call pinned, in a bare repository: `--git-dir=.` names the
 * folder's own repository, which git with `safe.bareRepository=explicit` uses
 * only when the call names it.
 */
export function pinnedGitFolderArgv(gitFolder: string, gitArgs: readonly string[]): string[] {
  return [
    'env', ...CLONE_LOCAL_GIT_ENV_VARS, ...AS_RECORDED_GIT_ENV_VARS,
    'git', '-C', gitFolder, ...CLONE_GIT_CONFIG_PINS, '--git-dir=.', ...gitArgs,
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
    'env', ...CLONE_REMOTE_GIT_ENV_VARS, ...AS_RECORDED_GIT_ENV_VARS,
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
 * Keys of a partial clone, which fetches what it does not hold. Refused with the shared set, which names the
 * promisor key of a remote; kept here because a host agent answers under the shared rules by their number.
 */
const PARTIAL_CLONE_KEY_PATTERNS: readonly RegExp[] = [/^extensions\.partialclone$/is, /^remote\..+\.partialclonefilter$/is];

/** Cap on the captured configuration listing. */
const CONFIG_READ_MAX_BUFFER_BYTES = 1_048_576;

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
    ? await checkOriginInUse(executor, clonePath, timeoutMs, expected)
    : ORIGIN_URL_REFUSED;
}

/**
 * The addresses git really uses for `origin`, to fetch and to push: the user's
 * or the host's configuration can rewrite the configured one or add others
 * (`insteadOf`, `pushInsteadOf`, `pushurl`, `url`). A rewrite to another form
 * of the same repository stays trusted. No network.
 */
async function checkOriginInUse(
  executor: CommandExecutorPort,
  clonePath: string,
  timeoutMs: number,
  expected: string,
): Promise<CloneConfigCheck> {
  for (const direction of [[], ['--push']]) {
    const run = await executor.run(
      pinnedLocalGitArgv(clonePath, ['remote', 'get-url', ...direction, '--all', 'origin']),
      { timeoutMs, maxBufferBytes: CONFIG_READ_MAX_BUFFER_BYTES },
    );
    if (run.exitCode !== 0 || run.error !== undefined) {
      return { outcome: 'unknown' };
    }
    const addresses = run.stdout.replace(/\n$/, '').split('\n');
    if (addresses.length !== 1 || normaliseRepositoryUrl(addresses[0]!) !== expected) {
      return ORIGIN_URL_REFUSED;
    }
  }
  return { outcome: 'trusted' };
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
  gitArgv: (path: string, gitArgs: readonly string[]) => string[] = pinnedLocalGitArgv,
): Promise<CloneConfigCheck> {
  try {
    const run = await executor.run(
      gitArgv(clonePath, CLONE_CONFIG_NAMES_GIT_ARGS),
      { timeoutMs, maxBufferBytes: CONFIG_READ_MAX_BUFFER_BYTES },
    );
    if (run.errorCode === 'max-buffer') {
      return { outcome: 'refused', reason: 'clone-config-untrusted', keys: ['unknown'] };
    }
    if (run.exitCode === null || run.error !== undefined || run.exitCode !== 0) {
      return { outcome: 'unknown' };
    }
    const keys = findUntrustedCloneConfigKeys(run.stdout, [...PARTIAL_CLONE_KEY_PATTERNS, ...extraKeyPatterns]);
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

/** Every setting of a merge: how it is computed, and the program of a merge driver, which no fixed setting covers. */
const MERGE_KEY_PATTERNS: readonly RegExp[] = [/^merge\..+$/is];

/**
 * Whether git may compute a merge in a repository that is named by its git folder: its settings are trusted and say
 * nothing about merges. An attributes file can then only name one of git's own drivers, which start no program. False
 * also when the settings could not be read.
 */
export async function gitFolderMayMerge(executor: CommandExecutorPort, gitFolder: string, timeoutMs: number): Promise<boolean> {
  const check = await checkCloneConfigTrusted(executor, gitFolder, timeoutMs, undefined, MERGE_KEY_PATTERNS, pinnedGitFolderArgv);
  return check.outcome === 'trusted';
}

/**
 * Exit 0: `.git` in the folder is a real folder, and it is the one that git uses there, alone. Git passes over a folder
 * that is empty or is no repository, and goes on in the folders above; a `commondir` file sends it to another one.
 */
const OWN_GIT_FOLDER_SCRIPT = [
  'cd -P -- "$1" && here=$(pwd -P) && [ ! -L .git ] && [ -d .git ] || exit 1',
  'shift; used=$("$@" 2>/dev/null) || exit 1',
  `[ "$used" = "$(printf '%s/.git\\n%s/.git' "$here" "$here")" ] || exit 1`,
].join('\n');

/** The question whether git uses the folder's own `.git` and nothing else: exit 0 is yes, 1 is no. */
export function ownGitFolderArgv(worktreePath: string): string[] {
  return [
    'sh', '-c', OWN_GIT_FOLDER_SCRIPT, 'fleet-git-folder', worktreePath,
    ...pinnedLocalGitArgv(worktreePath, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']),
  ];
}

/**
 * Whether the git folder of a lane that is recorded as a repository of its own is in its place and is the one git uses.
 * With anything else there, git would read another repository. False also when that could not be read.
 */
export async function hasOwnGitFolder(executor: CommandExecutorPort, worktreePath: string, timeoutMs: number): Promise<boolean> {
  try {
    const run = await executor.run(ownGitFolderArgv(worktreePath), { timeoutMs });
    return run.exitCode === 0 && run.error === undefined;
  } catch {
    return false;
  }
}

/**
 * Whether git may read the files of a lane that is a repository of its own: its git folder is in its place, its
 * settings are trusted and no repository is checked out inside it. False also when that could not be read.
 */
export async function ownRepositoryIsReadable(
  executor: CommandExecutorPort,
  worktreePath: string,
  timeoutMs: number,
): Promise<boolean> {
  return (await hasOwnGitFolder(executor, worktreePath, timeoutMs)) && (await filesAreReadable(executor, worktreePath, timeoutMs));
}

/** The settings are trusted and no repository is checked out inside: for a folder whose form is not recorded. */
export async function filesAreReadable(executor: CommandExecutorPort, worktreePath: string, timeoutMs: number): Promise<boolean> {
  const config = await checkCloneConfigTrusted(executor, worktreePath, timeoutMs);
  return config.outcome === 'trusted' && (await nestedRepositoryState(executor, worktreePath, timeoutMs)) === 'absent';
}

/**
 * Whether a nested repository recorded in the worktree's index is checked out.
 * Its changes are not part of a status read with `STATUS_NESTED_GIT_ARG`, so
 * only `absent` lets a caller call the worktree clean. `unknown` means the
 * index or a path could not be read. `gitArgv` builds the index read; a caller
 * with a stricter command prefix passes its own.
 */
export async function nestedRepositoryState(
  executor: CommandExecutorPort,
  worktreePath: string,
  timeoutMs: number,
  gitArgv: (path: string, gitArgs: readonly string[]) => string[] = pinnedLocalGitArgv,
): Promise<'absent' | 'present' | 'unknown'> {
  const gitlinks = await readGitlinkPaths(executor, gitArgv(worktreePath, INDEX_ENTRIES_GIT_ARGS), timeoutMs);
  if (gitlinks === null) {
    return 'unknown';
  }
  try {
    for (const gitlink of gitlinks) {
      const probe = await executor.run(['test', '-e', path.posix.join(worktreePath, gitlink, '.git')], { timeoutMs });
      if (probe.error !== undefined || (probe.exitCode !== 0 && probe.exitCode !== 1)) {
        return 'unknown';
      }
      if (probe.exitCode === 0) {
        return 'present';
      }
    }
    return 'absent';
  } catch {
    return 'unknown';
  }
}

/**
 * Paths of the nested repositories recorded in the worktree's index, or null
 * when the index could not be read in full.
 */
async function readGitlinkPaths(
  executor: CommandExecutorPort,
  argv: readonly string[],
  timeoutMs: number,
): Promise<string[] | null> {
  try {
    const run = await executor.run(argv, {
      timeoutMs,
      maxBufferBytes: INDEX_ENTRIES_MAX_BUFFER_BYTES,
    });
    return run.exitCode === 0 && run.error === undefined ? gitlinkPaths(run.stdout) : null;
  } catch {
    return null;
  }
}
