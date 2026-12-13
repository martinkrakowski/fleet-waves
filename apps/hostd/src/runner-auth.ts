import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { RUNNER_TOKEN_PATTERN, type CredentialUse, type RunnerAuth } from './pull-transport.js';

/** The credential file is one token and an optional trailing newline; anything longer is refused. */
export const MAX_CREDENTIAL_FILE_BYTES = 4096;

export type CredentialRefusal =
  | 'credential-missing'
  | 'credential-unreadable'
  | 'credential-not-regular'
  | 'credential-mode'
  | 'credential-too-large'
  | 'credential-malformed';

export type CredentialRead =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly reason: CredentialRefusal };

/** The slice of a file handle the reader uses; injectable so a failing handle can be tested. */
export interface CredentialHandle {
  stat(): Promise<{ readonly mode: number; isFile(): boolean }>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ readonly bytesRead: number }>;
  close(): Promise<void>;
}

export interface CredentialReadDeps {
  readonly open?: (path: string, flags: number) => Promise<CredentialHandle>;
}

// O_NOFOLLOW refuses a symlink at the final component; O_NONBLOCK keeps a FIFO from blocking the open.
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function errorCode(error: unknown): string | undefined {
  try {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the per-host runner credential: one open, then fstat and the read on that same handle, so the file
 * checked is the file read. It must be a regular file with mode exactly 0600, at most
 * `MAX_CREDENTIAL_FILE_BYTES`, holding one token in the guard's shape with at most one trailing newline.
 * No refusal carries the file's contents. Never throws.
 */
export async function readRunnerCredential(filePath: string, deps: CredentialReadDeps = {}): Promise<CredentialRead> {
  const openFile = deps.open ?? ((p: string, flags: number) => open(p, flags) as unknown as Promise<CredentialHandle>);
  let handle: CredentialHandle | undefined;
  try {
    try {
      handle = await openFile(filePath, OPEN_FLAGS);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') return { ok: false, reason: 'credential-missing' };
      // ELOOP is what O_NOFOLLOW reports for a symlink.
      if (code === 'ELOOP') return { ok: false, reason: 'credential-not-regular' };
      return { ok: false, reason: 'credential-unreadable' };
    }
    const info = await handle.stat();
    if (!info.isFile()) return { ok: false, reason: 'credential-not-regular' };
    if ((info.mode & 0o777) !== 0o600) return { ok: false, reason: 'credential-mode' };
    const buffer = Buffer.alloc(MAX_CREDENTIAL_FILE_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead <= 0) break;
      total += bytesRead;
    }
    if (total > MAX_CREDENTIAL_FILE_BYTES) return { ok: false, reason: 'credential-too-large' };
    let text = buffer.subarray(0, total).toString('utf8');
    if (text.endsWith('\n')) text = text.slice(0, -1);
    if (!RUNNER_TOKEN_PATTERN.test(text)) return { ok: false, reason: 'credential-malformed' };
    return { ok: true, token: text };
  } catch {
    return { ok: false, reason: 'credential-unreadable' };
  } finally {
    try {
      await handle?.close();
    } catch {
      // A failed close cannot change the answer.
    }
  }
}

/**
 * The runner's `RunnerAuth`. The two credential classes are disjoint: a pull request carries the
 * per-host credential, read from the file on every use so rotation and revocation take effect; a job
 * request carries only that job's grant token and never touches the file. A refusal is a throw whose
 * message is the typed reason, which the transport turns into `auth-failed`.
 */
export function createFileRunnerAuth(filePath: string, deps: CredentialReadDeps = {}): RunnerAuth {
  return {
    async credentialHeaders(use: CredentialUse) {
      if (use.kind === 'job') {
        if (typeof use.jobToken !== 'string' || !RUNNER_TOKEN_PATTERN.test(use.jobToken)) {
          throw new Error('job-token-malformed');
        }
        return { authorization: `Bearer ${use.jobToken}` };
      }
      const read = await readRunnerCredential(filePath, deps);
      if (!read.ok) throw new Error(read.reason);
      return { authorization: `Bearer ${read.token}` };
    },
  };
}
