/**
 * Renders the private ssh configuration and wrapper of one job folder, and
 * checks a real client's resolved settings through that wrapper.
 *
 * A job outlives the process that starts it, so it may not share a control
 * connection owned by that process. OpenSSH's first-obtained-value rule lets a
 * `Match all` block placed before the included user and system configs pin
 * `ControlMaster no`, `ControlPath none` and `ControlPersist no` for every host,
 * including the second ssh that `ProxyJump` starts: that jump gets the `-F`
 * config from the implicit `ProxyCommand`, not command-line options.
 *
 * Paths are restricted to `A-Za-z0-9._/-` and must be absolute because ssh runs
 * the jump through a shell. Settings printed by `ssh -G` are parsed once into
 * plain fields and decoded once through one `createCodec` schema before any
 * decision is made.
 */

import { types } from 'node:util';

import { createCodec } from '@fleet/shared';

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';

/** Absolute path whose characters a POSIX shell never splits or expands. */
const SAFE_PATH = /^\/[A-Za-z0-9._/-]*$/;

/** Ceiling on captured `ssh -G` answer bytes, and on the executor's buffer. */
const SSH_G_MAX_BYTES = 64 * 1024;

/** Budget for the local `ssh -G` call, which never connects to a host. */
const SSH_G_TIMEOUT_MS = 10_000;

/** One `key value` line from `ssh -G`; the value may be absent (empty). */
const SETTING_LINE = /^([A-Za-z0-9_]+)[ \t]+(.*)$/;

/**
 * What a client prints for a control path that is turned off. A client that
 * names no path at all leaves the line out; both spellings say that no
 * connection is shared.
 */
const CONTROL_PATH_DISABLED = 'none';

/** The only line names the decision reads. */
const READ_KEYS: readonly string[] = ['controlmaster', 'controlpath'];

/** Never used as an object key; ignored like any other name we do not read. */
const RESERVED_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/**
 * Only the two line names this check reads; `open-object` leaves any other
 * name out, and every field is a string, so no array is ever read.
 */
const SSH_G_SETTINGS = createCodec(
  'agy-job-ssh-g-settings',
  {
    kind: 'open-object',
    fields: {
      controlmaster: { kind: 'string', maxLength: 32, pattern: '^[A-Za-z0-9_-]+$' },
      controlpath: { optional: { kind: 'string', maxLength: 4096 } },
    },
  },
  { isProxy: types.isProxy },
);

/** One file rendered into the job's folder: its path and its exact text. */
export interface AgyJobSshFile {
  readonly path: string;
  readonly text: string;
}

/** The two files a job folder needs to keep every ssh connection private. */
export interface AgyJobSshFiles {
  readonly config: AgyJobSshFile;
  readonly wrapper: AgyJobSshFile;
}

export interface AgyJobSshFilesInput {
  readonly directory: string;
  readonly sshBin: string;
  readonly userConfig: string;
  readonly systemConfig: string;
}

function isSafePath(value: unknown): value is string {
  return typeof value === 'string' && SAFE_PATH.test(value);
}

/** Join one relative file name onto an already-validated absolute directory. */
function jobPath(directory: string, relative: string): string {
  const base = directory.replace(/\/+$/, '');
  return `${base}/${relative}`;
}

/**
 * The config and wrapper for one job folder, or null when any path is not
 * absolute or contains a character a shell would read.
 */
export function agyJobSshFiles(input: AgyJobSshFilesInput): AgyJobSshFiles | null {
  if (
    !isSafePath(input.directory)
    || !isSafePath(input.sshBin)
    || !isSafePath(input.userConfig)
    || !isSafePath(input.systemConfig)
  ) {
    return null;
  }
  const configPath = jobPath(input.directory, 'ssh_config');
  const wrapperPath = jobPath(input.directory, 'bin/ssh');
  return {
    config: {
      path: configPath,
      text: [
        'Match all',
        'ControlMaster no',
        'ControlPath none',
        'ControlPersist no',
        `Include ${input.userConfig}`,
        `Include ${input.systemConfig}`,
        '',
      ].join('\n'),
    },
    wrapper: {
      path: wrapperPath,
      text: `#!/bin/sh\nexec ${input.sshBin} -F ${configPath} "$@"\n`,
    },
  };
}

/**
 * Reads the `key value` lines of `ssh -G` into a plain candidate object for the
 * codec. Reserved names are ignored and never used as keys; repeated unknown
 * names (real `ssh -G` repeats `identityfile`) are overwritten; a repeated read
 * name or a line that is not a setting refuses the whole answer.
 */
function readSshGSettings(text: string): Record<string, string | null> | null {
  const settings: Record<string, string | null> = Object.create(null) as Record<string, string | null>;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) continue;
    const match = SETTING_LINE.exec(line);
    if (match === null) return null;
    const key = match[1];
    if (RESERVED_KEYS.includes(key)) continue;
    if (READ_KEYS.includes(key) && Object.hasOwn(settings, key)) return null;
    Object.defineProperty(settings, key, {
      value: match[2].length === 0 ? null : match[2],
      enumerable: true,
      writable: false,
      configurable: true,
    });
  }
  return settings;
}

/**
 * True only when the decoded answer says `controlmaster false` and names no
 * control path. A client prints `controlpath none` for a path that is turned
 * off and leaves the line out when it names none, so both spellings of "no
 * path" are private; a path that is named is not.
 */
function decodedSshGIsPrivate(stdout: string): boolean {
  if (Buffer.byteLength(stdout, 'utf8') > SSH_G_MAX_BYTES) return false;
  const candidate = readSshGSettings(stdout);
  if (candidate === null) return false;
  const decoded = SSH_G_SETTINGS.decode(candidate);
  if (!decoded.ok) return false;
  if (decoded.value.controlmaster !== 'false') return false;
  const controlPath = decoded.value.controlpath;
  return controlPath === undefined
    || controlPath.trim().toLowerCase() === CONTROL_PATH_DISABLED;
}

/**
 * Asks `<directory>/bin/ssh -G fleet-check` for its resolved settings and
 * reports whether this job's ssh shares no connection. Every failure — an
 * unsafe path, a non-zero exit, a spawn error, or an answer that does not
 * decode to a private setting — is false.
 */
export async function agyJobSshIsPrivate(
  executor: CommandExecutorPort,
  directory: string,
): Promise<boolean> {
  if (!isSafePath(directory)) return false;
  try {
    const result = await executor.run([jobPath(directory, 'bin/ssh'), '-G', 'fleet-check'], {
      maxBufferBytes: SSH_G_MAX_BYTES + 1,
      timeoutMs: SSH_G_TIMEOUT_MS,
    });
    return result.exitCode === 0
      && result.error === undefined
      && decodedSshGIsPrivate(result.stdout);
  } catch {
    return false;
  }
}
