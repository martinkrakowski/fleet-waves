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
 * the jump through a shell. The job folder must also be spelled in its normal
 * form, so every rendered path stays inside it. The two settings read from
 * `ssh -G` are parsed once into plain fields and decoded once through one
 * `createCodec` schema before any decision is made.
 */

import { types } from 'node:util';

import { createCodec } from '@fleet/shared';

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';

/** Absolute path whose characters a POSIX shell never splits or expands. */
const SAFE_PATH = /^\/[A-Za-z0-9._/-]*$/;

/** Path components that a normalised path never holds. */
const NON_NORMAL_COMPONENTS: readonly string[] = ['', '.', '..'];

/** Ceiling on captured `ssh -G` answer bytes, and on the executor's buffer. */
const SSH_G_MAX_BYTES = 64 * 1024;

/** Budget for the local `ssh -G` call, which never connects to a host. */
const SSH_G_TIMEOUT_MS = 10_000;

/** One `key value` line from `ssh -G`; the value may be absent (empty). */
const SETTING_LINE = /^([A-Za-z0-9_]+)[ \t]+(.*)$/;

/**
 * OpenSSH reads `ControlPath none` as "off". A client either prints it that way
 * or leaves the line out; both are accepted.
 */
const CONTROL_PATH_DISABLED = 'none';

/** The only line names the decision reads; every other name is ignored. */
const READ_KEYS: readonly string[] = ['controlmaster', 'controlpath'];

/** The two settings this check reads. Both are strings, so no array is read. */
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

/** A safe path in normal form: not `/`, no empty, `.` or `..` component. */
function isJobDirectory(value: unknown): value is string {
  return isSafePath(value)
    && value.slice(1).split('/').every((component) => !NON_NORMAL_COMPONENTS.includes(component));
}

/** Join one relative file name onto an already-validated job folder. */
function jobPath(directory: string, relative: string): string {
  return `${directory}/${relative}`;
}

/**
 * The config and wrapper for one job folder, or null when any path is not
 * absolute or contains a character a shell would read, or the job folder is not
 * in normal form.
 */
export function agyJobSshFiles(input: AgyJobSshFilesInput): AgyJobSshFiles | null {
  if (
    !isJobDirectory(input.directory)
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
 * Reads the two settings of an `ssh -G` answer into a plain candidate object for
 * the codec. Any other name is dropped here, so neither the number nor the
 * length of unknown settings reaches the codec and no reserved name becomes a
 * key. A repeated read name or a line that is not a setting refuses the whole
 * answer.
 */
function readSshGSettings(text: string): Record<string, string | null> | null {
  const settings: Record<string, string | null> = Object.create(null) as Record<string, string | null>;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) continue;
    const match = SETTING_LINE.exec(line);
    if (match === null) return null;
    const key = match[1];
    if (!READ_KEYS.includes(key)) continue;
    if (Object.hasOwn(settings, key)) return null;
    settings[key] = match[2].length === 0 ? null : match[2];
  }
  return settings;
}

/**
 * True only when the decoded answer says `controlmaster false` and names no
 * control path: the line is absent or says `none`.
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
  if (!isJobDirectory(directory)) return false;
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
