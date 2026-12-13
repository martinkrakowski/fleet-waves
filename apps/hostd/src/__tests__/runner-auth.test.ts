import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  MAX_CREDENTIAL_FILE_BYTES,
  createFileRunnerAuth,
  readRunnerCredential,
  type CredentialHandle,
} from '../runner-auth.js';

const TOKEN = 'runner-credential-canary-aaaaaaaaaaaaaaaaaaaa';
const JOB_TOKEN = 'job-token-canary-aaaaaaaaaaaaaaaaaaaaaaaaaaaa';
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'runner-auth-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function place(name: string, content: string, mode = 0o600): Promise<string> {
  const file = path.join(dir, name);
  await writeFile(file, content);
  await chmod(file, mode);
  return file;
}

describe('readRunnerCredential', () => {
  it('reads a 0600 regular file and trims exactly one trailing newline', async () => {
    expect(await readRunnerCredential(await place('a', TOKEN))).toEqual({ ok: true, token: TOKEN });
    expect(await readRunnerCredential(await place('b', `${TOKEN}\n`))).toEqual({ ok: true, token: TOKEN });
    expect(await readRunnerCredential(await place('c', `${TOKEN}\n\n`))).toEqual({ ok: false, reason: 'credential-malformed' });
  });

  it('refuses every mode other than exactly 0600', async () => {
    for (const mode of [0o644, 0o640, 0o400, 0o700, 0o660, 0o666]) {
      expect(await readRunnerCredential(await place(`m${mode.toString(8)}`, TOKEN, mode))).toEqual({
        ok: false,
        reason: 'credential-mode',
      });
    }
  });

  it('refuses a symlink, a directory, a FIFO and a missing file', async () => {
    const target = await place('target', TOKEN);
    const link = path.join(dir, 'link');
    await symlink(target, link);
    expect(await readRunnerCredential(link)).toEqual({ ok: false, reason: 'credential-not-regular' });
    const sub = path.join(dir, 'subdir');
    await mkdir(sub);
    expect(await readRunnerCredential(sub)).toEqual({ ok: false, reason: 'credential-not-regular' });
    const fifo = path.join(dir, 'fifo');
    execFileSync('mkfifo', [fifo]);
    expect(await readRunnerCredential(fifo)).toEqual({ ok: false, reason: 'credential-not-regular' });
    expect(await readRunnerCredential(path.join(dir, 'nope'))).toEqual({ ok: false, reason: 'credential-missing' });
  });

  it('refuses an oversized file and a malformed token, never echoing contents', async () => {
    const big = await readRunnerCredential(await place('big', 'a'.repeat(MAX_CREDENTIAL_FILE_BYTES + 1)));
    expect(big).toEqual({ ok: false, reason: 'credential-too-large' });
    for (const [name, content] of [
      ['ctl', `${TOKEN}\u0001`],
      ['short', 'a'.repeat(31)],
      ['long', 'a'.repeat(257)],
      ['space', `${TOKEN} x`],
      ['empty', ''],
    ] as const) {
      const result = await readRunnerCredential(await place(name, content));
      expect(result).toEqual({ ok: false, reason: 'credential-malformed' });
      expect(JSON.stringify(result)).not.toContain(content.slice(0, 8) || 'zzzz');
    }
  });

  it('opens once and reads the file it checked: stat and read go to the same handle', async () => {
    const calls: string[] = [];
    const handle: CredentialHandle = {
      stat: async () => {
        calls.push('stat');
        return { mode: 0o100600, isFile: () => true };
      },
      read: async (buffer, offset, length) => {
        calls.push('read');
        const bytes = Buffer.from(TOKEN);
        const n = Math.min(bytes.length, length);
        buffer.set(bytes.subarray(0, n), offset);
        return { bytesRead: calls.filter((c) => c === 'read').length === 1 ? n : 0 };
      },
      close: async () => {
        calls.push('close');
      },
    };
    const open = vi.fn(async () => handle);
    expect(await readRunnerCredential('/x', { open })).toEqual({ ok: true, token: TOKEN });
    expect(open).toHaveBeenCalledTimes(1);
    expect(calls[0]).toBe('stat');
    expect(calls.at(-1)).toBe('close');
  });

  it('opens with O_NOFOLLOW', async () => {
    const open = vi.fn(async (): Promise<CredentialHandle> => {
      throw Object.assign(new Error('x'), { code: 'EACCES' });
    });
    expect(await readRunnerCredential('/x', { open })).toEqual({ ok: false, reason: 'credential-unreadable' });
    const flags = (open.mock.calls[0] as unknown as [string, number])[1];
    expect(flags & 0o400000).toBe(0o400000); // O_NOFOLLOW on Linux
  });
});

describe('createFileRunnerAuth', () => {
  it('reads the file on every pull use, so a rotated credential is picked up', async () => {
    const file = await place('rot', TOKEN);
    const auth = createFileRunnerAuth(file);
    expect(await auth.credentialHeaders({ kind: 'pull' })).toEqual({ authorization: `Bearer ${TOKEN}` });
    const rotated = 'rotated-credential-aaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    await writeFile(file, rotated);
    expect(await auth.credentialHeaders({ kind: 'pull' })).toEqual({ authorization: `Bearer ${rotated}` });
    await chmod(file, 0o644);
    await expect(auth.credentialHeaders({ kind: 'pull' })).rejects.toThrow('credential-mode');
  });

  it('a job request carries only the job token and never reads the credential file', async () => {
    const open = vi.fn();
    const auth = createFileRunnerAuth('/nonexistent', { open });
    expect(await auth.credentialHeaders({ kind: 'job', jobToken: JOB_TOKEN })).toEqual({ authorization: `Bearer ${JOB_TOKEN}` });
    expect(open).not.toHaveBeenCalled();
    await expect(auth.credentialHeaders({ kind: 'job', jobToken: 'short' })).rejects.toThrow('job-token-malformed');
  });

  it('a refusal message never contains the credential', async () => {
    const file = await place('leak', TOKEN, 0o644);
    const auth = createFileRunnerAuth(file);
    const error = await Promise.resolve(auth.credentialHeaders({ kind: 'pull' })).catch((e: Error) => e);
    expect(String((error as Error).message)).not.toContain(TOKEN);
  });
});
