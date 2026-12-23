import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ShadowLedgerFileAdapter } from '../ShadowLedgerFileAdapter.adapter.js';

const LEDGER_RELATIVE = path.join('shadow-pull', 'ledger.jsonl');

function pendingInput(attemptId = 'attempt-1', overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    attemptId,
    runId: 'run-1',
    runnerId: 'runner-1',
    baseCommit: 'base-sha',
    sshSessionId: 'ssh-1',
    at: '2026-12-14T10:00:00.000Z',
    repository: 'acme/app',
    worktree: `/wt/${attemptId}`,
    briefRef: 'brief-1',
    seat: { agent: 'build', model: 'model-a', variant: null },
    timeoutSeconds: 600,
    ...overrides,
  };
}

function resultInput(jobId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jobId,
    state: 'completed',
    outcome: 'succeeded',
    reason: '',
    at: '2026-12-14T10:05:00.000Z',
    ...overrides,
  };
}

describe('ShadowLedgerFileAdapter', () => {
  let stateDir: string;
  let ledgerPath: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shadow-ledger-'));
    ledgerPath = path.join(stateDir, LEDGER_RELATIVE);
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  it('refuses blank stateDir in constructor', () => {
    expect(() => new ShadowLedgerFileAdapter({ stateDir: '   ' })).toThrow(TypeError);
    expect(() => new ShadowLedgerFileAdapter({ stateDir: '' })).toThrow(TypeError);
  });

  it('refuses invalid or hostile ledger append requests without touching the file', async () => {
    const adapter = new ShadowLedgerFileAdapter({ stateDir });
    const hostileGetter = pendingInput();
    Object.defineProperty(hostileGetter, 'repository', {
      enumerable: true,
      get() {
        throw new Error('getter');
      },
    });
    const polluting = JSON.parse(JSON.stringify(pendingInput())) as Record<string, unknown>;
    Object.defineProperty(polluting, '__proto__', { value: 'x', enumerable: true });
    const proxied = new Proxy(pendingInput(), {});

    const hostile: unknown[] = [null, 'attempt-1', 42, [], hostileGetter, polluting, proxied, { ...pendingInput(), extra: 1 }];
    for (const input of hostile) {
      expect(await adapter.appendPending(input)).toEqual({ ok: false, reason: 'invalid-request' });
    }
    expect(await adapter.appendSkipped({ attemptId: 'attempt-1', reason: 'raw free text', sshSessionId: 's', at: '2026-12-14T10:00:00.000Z' })).toEqual({
      ok: false,
      reason: 'invalid-request',
    });
    expect(await adapter.appendResult(resultInput('attempt-1.s1', { state: 'bogus' }))).toEqual({
      ok: false,
      reason: 'invalid-request',
    });
    await expect(fs.stat(ledgerPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('appends one line per kind and reads them back in append order', async () => {
    const adapter = new ShadowLedgerFileAdapter({ stateDir });
    const pending = await adapter.appendPending(pendingInput());
    expect(pending.ok).toBe(true);
    if (!pending.ok) return;
    expect(pending.entry).toMatchObject({
      kind: 'shadow-pending',
      jobId: 'attempt-1.s1',
      leaseId: 'attempt-1.s1.l1',
      epoch: 1,
    });
    await adapter.appendSkipped({ attemptId: 'attempt-2', reason: 'runner-busy', sshSessionId: 'ssh-2', at: '2026-12-14T10:01:00.000Z' });
    await adapter.appendSubmitted({ jobId: 'attempt-1.s1', leaseId: 'attempt-1.s1.l1', epoch: 1, at: '2026-12-14T10:02:00.000Z' });
    await adapter.appendResult(resultInput('attempt-1.s1'));

    const read = await adapter.readEntries();
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.entries.map((entry) => entry.kind)).toEqual([
      'shadow-pending',
      'shadow-skipped',
      'shadow-submitted',
      'shadow-result',
    ]);
    const raw = (await fs.readFile(ledgerPath, 'utf8')).split('\n');
    expect(raw.filter((line) => line !== '')).toHaveLength(4);
  });

  it('admission refusal writes a skipped entry with a fixed reason code', async () => {
    const adapter = new ShadowLedgerFileAdapter({ stateDir });
    const skipped = await adapter.appendSkipped({
      attemptId: 'attempt-1',
      reason: 'runner-busy',
      sshSessionId: 'ssh-1',
      at: '2026-12-14T10:00:00.000Z',
    });
    expect(skipped).toMatchObject({ ok: true, entry: { kind: 'shadow-skipped', reason: 'runner-busy' } });
    expect(
      await adapter.appendSkipped({
        attemptId: 'attempt-1',
        reason: 'Bearer secret-token',
        sshSessionId: 'ssh-1',
        at: '2026-12-14T10:00:00.000Z',
      }),
    ).toEqual({ ok: false, reason: 'invalid-request' });
    const raw = await fs.readFile(ledgerPath, 'utf8');
    expect(raw).not.toContain('secret-token');
  });

  it('refuses unreadable or malformed ledger without resetting epoch', async () => {
    const adapter = new ShadowLedgerFileAdapter({ stateDir });
    await adapter.appendPending(pendingInput('attempt-1'));
    await adapter.appendPending(pendingInput('attempt-2'));
    const good = await fs.readFile(ledgerPath, 'utf8');

    const malformedLines = [
      'not json',
      'null',
      '[]',
      '"text"',
      JSON.stringify({ kind: 'shadow-skipped', attemptId: 'attempt-1' }),
      JSON.stringify({ ...JSON.parse(good.split('\n')[0]), runId: undefined }),
      JSON.stringify({ ...JSON.parse(good.split('\n')[0]), extra: true }),
      JSON.stringify({ ...JSON.parse(good.split('\n')[0]), epoch: 0 }),
      JSON.stringify({ ...JSON.parse(good.split('\n')[0]), epoch: 1.5 }),
      JSON.stringify({ ...JSON.parse(good.split('\n')[0]), jobId: 'attempt-9.s1' }),
      JSON.stringify({ ...JSON.parse(good.split('\n')[0]), kind: 'shadow-mystery' }),
    ];
    for (const line of malformedLines) {
      await fs.writeFile(ledgerPath, `${good}${line}\n`);
      const before = await fs.readFile(ledgerPath, 'utf8');
      expect(await adapter.readEntries()).toEqual({ ok: false, reason: 'ledger-malformed', line: 3 });
      expect(await adapter.appendPending(pendingInput('attempt-3'))).toEqual({ ok: false, reason: 'ledger-malformed' });
      expect(await fs.readFile(ledgerPath, 'utf8')).toBe(before);
    }

    // A final line without its newline (crash or ENOSPC mid-append, or valid
    // JSON missing only the delimiter) is malformed: never truncated, never
    // dropped, and no append may follow it.
    const unterminated = [
      { content: `${good}{"kind":"shadow-skipped"`, line: 3 },
      { content: good.trimEnd(), line: 2 },
      { content: `{"kind":"shadow-skipped"`, line: 1 },
    ];
    for (const { content, line } of unterminated) {
      await fs.writeFile(ledgerPath, content);
      const before = await fs.readFile(ledgerPath, 'utf8');
      expect(await adapter.readEntries()).toEqual({ ok: false, reason: 'ledger-malformed', line });
      expect(await adapter.appendPending(pendingInput('attempt-4'))).toEqual({ ok: false, reason: 'ledger-malformed' });
      expect(await fs.readFile(ledgerPath, 'utf8')).toBe(before);
    }

    await fs.rm(ledgerPath);
    await fs.mkdir(ledgerPath);
    expect(await adapter.readEntries()).toEqual({ ok: false, reason: 'ledger-unreadable' });
    expect(await adapter.appendPending(pendingInput('attempt-3'))).toEqual({ ok: false, reason: 'ledger-unreadable' });
    await fs.rm(ledgerPath, { recursive: true });

    await fs.writeFile(path.join(stateDir, 'elsewhere.jsonl'), good);
    await fs.symlink(path.join(stateDir, 'elsewhere.jsonl'), ledgerPath);
    expect(await adapter.readEntries()).toEqual({ ok: false, reason: 'ledger-unreadable' });
    expect(await adapter.appendPending(pendingInput('attempt-3'))).toEqual({ ok: false, reason: 'ledger-unreadable' });
    await fs.rm(ledgerPath);

    await fs.writeFile(ledgerPath, good);
    const next = await new ShadowLedgerFileAdapter({ stateDir }).appendPending(pendingInput('attempt-3'));
    expect(next).toMatchObject({ ok: true, entry: { epoch: 3 } });
  });

  it('a ledger directory that cannot be looked up is unreadable, never empty', async () => {
    const notADirectory = path.join(stateDir, 'file');
    await fs.writeFile(notADirectory, '');
    expect(await new ShadowLedgerFileAdapter({ stateDir: notADirectory }).readEntries()).toEqual({ ok: false, reason: 'ledger-unreadable' });
    expect(await new ShadowLedgerFileAdapter({ stateDir }).readEntries()).toEqual({ ok: true, entries: [] });
  });

  it('a ledger removed while it is read is unreadable, never empty', async () => {
    const adapter = new ShadowLedgerFileAdapter({ stateDir });
    await adapter.appendPending(pendingInput());
    const mkdir = fs.mkdir.bind(fs);
    const spy = vi.spyOn(fs, 'mkdir').mockImplementationOnce(async (...args) => {
      await fs.rm(path.dirname(ledgerPath), { recursive: true });
      return mkdir(...args);
    });
    try {
      expect(await adapter.readEntries()).toEqual({ ok: false, reason: 'ledger-unreadable' });
    } finally {
      spy.mockRestore();
    }
  });

  /** Removes the ledger just before its nth lookup; the returned function says whether that lookup came. */
  function removeLedgerBeforeLookup(nth: number): { removed: () => boolean; restore: () => void } {
    const lstat = fs.lstat.bind(fs) as (target: unknown, ...rest: unknown[]) => Promise<never>;
    let lookups = 0;
    const spy = vi.spyOn(fs, 'lstat').mockImplementation((async (target: unknown, ...rest: unknown[]) => {
      if (target === ledgerPath) {
        lookups += 1;
        if (lookups === nth) await fs.rm(ledgerPath);
      }
      return lstat(target, ...rest);
    }) as typeof fs.lstat);
    return { removed: () => lookups >= nth, restore: () => spy.mockRestore() };
  }

  it.each([2, 3])('a ledger removed just before lookup %i of a read is unreadable, never empty', async (nth) => {
    await new ShadowLedgerFileAdapter({ stateDir }).appendPending(pendingInput());
    const removal = removeLedgerBeforeLookup(nth);
    try {
      expect(await new ShadowLedgerFileAdapter({ stateDir }).readEntries()).toEqual({ ok: false, reason: 'ledger-unreadable' });
      expect(removal.removed()).toBe(true);
    } finally {
      removal.restore();
    }
  });

  it('an append refuses a ledger removed after its lookup and starts no new one', async () => {
    await new ShadowLedgerFileAdapter({ stateDir }).appendPending(pendingInput());
    const removal = removeLedgerBeforeLookup(2);
    try {
      expect(await new ShadowLedgerFileAdapter({ stateDir }).appendPending(pendingInput('attempt-2'))).toEqual({
        ok: false,
        reason: 'ledger-unreadable',
      });
      expect(removal.removed()).toBe(true);
    } finally {
      removal.restore();
    }
    await expect(fs.stat(ledgerPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('an append refuses a ledger removed after it was read and starts no new one', async () => {
    const adapter = new ShadowLedgerFileAdapter({ stateDir });
    await adapter.appendPending(pendingInput());
    const open = fs.open.bind(fs);
    let removed = false;
    const spy = vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      if (target === ledgerPath && typeof flags === 'number' && (flags & fs.constants.O_WRONLY) !== 0) {
        await fs.rm(ledgerPath);
        removed = true;
      }
      return open(target, flags, mode);
    });
    try {
      expect(await adapter.appendPending(pendingInput('attempt-2'))).toEqual({ ok: false, reason: 'ledger-unreadable' });
      expect(removed).toBe(true);
    } finally {
      spy.mockRestore();
    }
    await expect(fs.stat(ledgerPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('returns lock-timeout when ledger lock cannot be acquired', async () => {
    const adapter = new ShadowLedgerFileAdapter({ stateDir, lockTimeoutMs: 1 });
    await fs.mkdir(path.dirname(ledgerPath), { recursive: true });
    await fs.writeFile(`${ledgerPath}.lock`, 'not-a-lock-record');
    expect(await adapter.appendPending(pendingInput())).toEqual({ ok: false, reason: 'lock-timeout' });
    expect(await adapter.readEntries()).toEqual({ ok: false, reason: 'lock-timeout' });
    await expect(fs.stat(ledgerPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a submission that answers no pending entry without exhausting the epoch', async () => {
    const adapter = new ShadowLedgerFileAdapter({ stateDir });
    const pending = await adapter.appendPending(pendingInput('attempt-1'));
    expect(pending.ok).toBe(true);
    const before = await fs.readFile(ledgerPath, 'utf8');
    const forged = { jobId: 'attempt-1.s1', leaseId: 'attempt-1.s1.l1', epoch: Number.MAX_SAFE_INTEGER, at: '2026-12-14T10:02:00.000Z' };
    expect(await adapter.appendSubmitted(forged)).toEqual({ ok: false, reason: 'invalid-request' });
    expect(await adapter.appendSubmitted({ ...forged, epoch: 2 })).toEqual({ ok: false, reason: 'invalid-request' });
    expect(await adapter.appendSubmitted({ ...forged, epoch: 1, leaseId: 'attempt-1.s1.l2' })).toEqual({
      ok: false,
      reason: 'invalid-request',
    });
    expect(await fs.readFile(ledgerPath, 'utf8')).toBe(before);
    expect(await adapter.appendPending(pendingInput('attempt-2'))).toMatchObject({ ok: true, entry: { epoch: 2 } });
  });

  it('treats a stored submission that answers no pending entry as malformed', async () => {
    const adapter = new ShadowLedgerFileAdapter({ stateDir });
    await adapter.appendPending(pendingInput('attempt-1'));
    const good = await fs.readFile(ledgerPath, 'utf8');
    const forged = { kind: 'shadow-submitted', jobId: 'attempt-1.s1', leaseId: 'attempt-1.s1.l1', epoch: Number.MAX_SAFE_INTEGER, at: '2026-12-14T10:02:00.000Z' };
    await fs.writeFile(ledgerPath, `${good}${JSON.stringify(forged)}\n`);
    expect(await adapter.readEntries()).toEqual({ ok: false, reason: 'ledger-malformed', line: 2 });
    expect(await adapter.appendPending(pendingInput('attempt-2'))).toEqual({ ok: false, reason: 'ledger-malformed' });
  });

  it('refuses an exhausted epoch without wrapping', async () => {
    await fs.mkdir(path.dirname(ledgerPath), { recursive: true });
    const exhausted = {
      kind: 'shadow-pending',
      attemptId: 'attempt-1',
      jobId: 'attempt-1.s1',
      leaseId: 'attempt-1.s1.l1',
      epoch: Number.MAX_SAFE_INTEGER,
      runId: 'run-1',
      runnerId: 'runner-1',
      baseCommit: 'base-sha',
      sshSessionId: 'ssh-1',
      at: '2026-12-14T10:00:00.000Z',
      repository: 'acme/app',
      worktree: '/wt/attempt-1',
      briefRef: 'brief-1',
      seat: { agent: null, model: null, variant: null },
      timeoutSeconds: 600,
    };
    await fs.writeFile(ledgerPath, `${JSON.stringify(exhausted)}\n`);
    const before = await fs.readFile(ledgerPath, 'utf8');
    const adapter = new ShadowLedgerFileAdapter({ stateDir });
    expect(await adapter.appendPending(pendingInput('attempt-2'))).toEqual({ ok: false, reason: 'epoch-exhausted' });
    expect(await fs.readFile(ledgerPath, 'utf8')).toBe(before);
  });

  it('epoch strictly increases across a crash and across 5000 jobs', { timeout: 600_000 }, async () => {
    const first = new ShadowLedgerFileAdapter({ stateDir });
    const epochs: number[] = [];
    for (let index = 0; index < 3; index += 1) {
      const result = await first.appendPending(pendingInput('attempt-crash'));
      if (result.ok) epochs.push(result.entry.epoch);
    }
    // A new adapter over the same state directory models a restart after a crash.
    const restarted = new ShadowLedgerFileAdapter({ stateDir });
    const afterCrash = await restarted.appendPending(pendingInput('attempt-crash'));
    expect(afterCrash).toMatchObject({ ok: true, entry: { epoch: 4, jobId: 'attempt-crash.s4' } });
    if (afterCrash.ok) epochs.push(afterCrash.entry.epoch);

    for (let index = 0; index < 5000; index += 1) {
      const result = await restarted.appendPending(pendingInput(`attempt-${index}`));
      if (!result.ok) throw new Error(`append ${index} refused: ${result.reason}`);
      epochs.push(result.entry.epoch);
    }
    expect(epochs.slice(0, 3)).toEqual([1, 2, 3]);
    for (let index = 1; index < epochs.length; index += 1) {
      expect(epochs[index]).toBe(epochs[index - 1] + 1);
    }
    expect(epochs.at(-1)).toBe(5004);
  });
});
