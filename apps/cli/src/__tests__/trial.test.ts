import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CliUsageError } from '../commands/payload.js';
import type { FileLockOptions } from '../file-store.js';
import { runCli, type CliIo } from '../index.js';
import { decodeTrialText, TRIAL_LOCK_WAIT_MS, TRIAL_MAX_ASSIGNMENTS, TRIAL_MAX_BYTES, trialCommand } from '../trial.js';

interface RunResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  readonly json: Record<string, unknown> | undefined;
}

interface StoredTrial {
  readonly schemaVersion: number;
  readonly arms: string[];
  readonly assignments: readonly { readonly workOrder: string; readonly arm: string }[];
}

async function run(argv: readonly string[], stateDir?: string, lock?: FileLockOptions): Promise<RunResult> {
  let out = '';
  let err = '';
  const io: CliIo = {
    stdout: (text) => { out += text; },
    stderr: (text) => { err += text; },
  };
  const code = await trialCommand(argv, io, {
    ...(stateDir === undefined ? {} : { stateDir }),
    ...(lock === undefined ? {} : { lock }),
  });
  return { code, out, err, json: out.trim() === '' ? undefined : JSON.parse(out.trim()) as Record<string, unknown> };
}

function trialFile(dir: string, name: string): string {
  return join(dir, 'trials', `${name}.json`);
}

async function readStored(dir: string, name: string): Promise<StoredTrial> {
  return JSON.parse(await readFile(trialFile(dir, name), 'utf8')) as StoredTrial;
}

async function listFiles(dir: string): Promise<string[]> {
  return await readdir(dir).catch(() => []);
}

const DEAD_PID = 4242;
const LIVE_PID = 4343;

/** Probes of an invented host on which only `DEAD_PID` is gone; no real waiting unless a test asks for it. */
const PROBES: FileLockOptions = {
  timeoutMs: 0,
  hostTag: 'example-host',
  readBootId: () => 'example-boot',
  isPidAlive: (pid) => pid !== DEAD_PID,
  onTakeover: () => undefined,
};

function lockText(pid: number): string {
  return JSON.stringify({ pid, nonce: '0123456789abcdef', time: Date.now(), host: 'example-host', bootId: 'example-boot' });
}

function assignArgs(workOrder: string): string[] {
  return ['assign', '--trial', 'alpha', '--arms', 'a,b', '--work-order', workOrder];
}

describe('trial command', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fleet-trial-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('alternates across the arms', async () => {
    const expected = ['a', 'b', 'c', 'a', 'b', 'c', 'a'];
    for (let index = 0; index < expected.length; index += 1) {
      const result = await run(
        ['assign', '--trial', 'alpha', '--arms', 'a,b,c', '--work-order', `wo-${index}`],
        dir,
      );
      expect(result.code).toBe(0);
      expect(result.json).toMatchObject({
        outcome: 'recorded',
        trial: 'alpha',
        workOrder: `wo-${index}`,
        arm: expected[index],
      });
    }
    const stored = await readStored(dir, 'alpha');
    expect(stored.schemaVersion).toBe(1);
    expect(stored.arms).toEqual(['a', 'b', 'c']);
    expect(stored.assignments.map((row) => row.workOrder)).toEqual(expected.map((_, i) => `wo-${i}`));
    expect(stored.assignments.map((row) => row.arm)).toEqual(expected);
    expect(await listFiles(join(dir, 'trials'))).toEqual(['alpha.json']);
  });

  it('the same work order keeps its arm', async () => {
    const first = await run(['assign', '--trial', 'alpha', '--arms', 'a,b', '--work-order', 'wo-1'], dir);
    expect(first.code).toBe(0);
    expect(first.json?.['arm']).toBe('a');
    const second = await run(['assign', '--trial', 'alpha', '--arms', 'a,b', '--work-order', 'wo-2'], dir);
    expect(second.json?.['arm']).toBe('b');
    const repeat = await run(['assign', '--trial', 'alpha', '--arms', 'a,b', '--work-order', 'wo-1'], dir);
    expect(repeat.code).toBe(0);
    expect(repeat.json?.['arm']).toBe('a');
    expect((await readStored(dir, 'alpha')).assignments).toHaveLength(2);
  });

  it('refuses a changed arm list', async () => {
    const created = await run(['assign', '--trial', 'alpha', '--arms', 'a,b', '--work-order', 'wo-1'], dir);
    expect(created.code).toBe(0);
    const before = await readFile(trialFile(dir, 'alpha'), 'utf8');
    for (const arms of ['a,b,c', 'b,a', 'a']) {
      const result = await run(['assign', '--trial', 'alpha', '--arms', arms, '--work-order', 'wo-2'], dir);
      expect(result.code).toBe(1);
      expect(result.json).toMatchObject({ outcome: 'refused', reason: 'changed-arms' });
      expect(await readFile(trialFile(dir, 'alpha'), 'utf8')).toBe(before);
    }
  });

  it('refuses a lock with an unknown owner, names it, and works once it is removed', async () => {
    expect((await run(assignArgs('wo-1'), dir)).code).toBe(0);
    const before = await readFile(trialFile(dir, 'alpha'), 'utf8');
    const lockPath = `${trialFile(dir, 'alpha')}.lock`;
    await writeFile(lockPath, '', { flag: 'wx' });
    const blocked = await run(assignArgs('wo-2'), dir, PROBES);
    expect(blocked.code).toBe(1);
    expect(blocked.json).toEqual({
      outcome: 'refused',
      reason: 'lock-held',
      lock: { file: lockPath, reason: 'empty-lock' },
    });
    expect(await readFile(trialFile(dir, 'alpha'), 'utf8')).toBe(before);
    await rm(lockPath);
    const after = await run(assignArgs('wo-2'), dir, PROBES);
    expect(after.code).toBe(0);
    expect(after.json?.['arm']).toBe('b');
  });

  it('takes over the lock of an owner that is gone', async () => {
    await mkdir(join(dir, 'trials'));
    await writeFile(`${trialFile(dir, 'alpha')}.lock`, lockText(DEAD_PID));
    const result = await run(assignArgs('wo-1'), dir, { ...PROBES, timeoutMs: 5000 });
    expect(result.code).toBe(0);
    expect(result.json?.['arm']).toBe('a');
    expect(await listFiles(join(dir, 'trials'))).toEqual(['alpha.json']);
  });

  it('leaves the lock of a live owner in place', async () => {
    await mkdir(join(dir, 'trials'));
    const lockPath = `${trialFile(dir, 'alpha')}.lock`;
    const held = lockText(LIVE_PID);
    await writeFile(lockPath, held);
    const result = await run(assignArgs('wo-1'), dir, PROBES);
    expect(result.code).toBe(1);
    expect(result.json).toMatchObject({ reason: 'lock-held', lock: { file: lockPath, reason: 'live-holder' } });
    expect(await readFile(lockPath, 'utf8')).toBe(held);
    expect(await listFiles(join(dir, 'trials'))).toEqual(['alpha.json.lock']);
  });

  it('lets two callers recover one lock without losing an assignment', async () => {
    await mkdir(join(dir, 'trials'));
    await writeFile(`${trialFile(dir, 'alpha')}.lock`, lockText(DEAD_PID));
    let takeovers = 0;
    const lock: FileLockOptions = { ...PROBES, timeoutMs: 5000, onTakeover: () => { takeovers += 1; } };
    const results = await Promise.all([run(assignArgs('wo-1'), dir, lock), run(assignArgs('wo-2'), dir, lock)]);
    expect(results.map((result) => result.code)).toEqual([0, 0]);
    expect(results.map((result) => result.json?.['arm']).sort()).toEqual(['a', 'b']);
    expect((await readStored(dir, 'alpha')).assignments).toHaveLength(2);
    expect(takeovers).toBe(1);
    expect(await listFiles(join(dir, 'trials'))).toEqual(['alpha.json']);
  });

  it('keeps a live lock that replaced the judged one during a recovery', async () => {
    await mkdir(join(dir, 'trials'));
    const lockPath = `${trialFile(dir, 'alpha')}.lock`;
    const fresh = lockText(LIVE_PID);
    await writeFile(lockPath, lockText(DEAD_PID));
    const result = await run(assignArgs('wo-1'), dir, {
      ...PROBES,
      beforeTakeoverRecheck: () => writeFile(lockPath, fresh),
    });
    expect(result.code).toBe(1);
    expect(result.json).toMatchObject({ outcome: 'refused', reason: 'lock-held' });
    expect(await readFile(lockPath, 'utf8')).toBe(fresh);
    expect(await listFiles(join(dir, 'trials'))).toEqual(['alpha.json.lock']);
  });

  it('waits several seconds for a lock by default', () => {
    expect(TRIAL_LOCK_WAIT_MS).toBeGreaterThanOrEqual(5000);
    expect(TRIAL_LOCK_WAIT_MS).toBeLessThanOrEqual(30_000);
  });

  it('refuses a write past the assignment and byte limits and keeps the record readable', async () => {
    await mkdir(join(dir, 'trials'), { recursive: true });
    const path = trialFile(dir, 'full');
    const full = {
      schemaVersion: 1,
      arms: ['a', 'b'],
      assignments: Array.from({ length: TRIAL_MAX_ASSIGNMENTS }, (_, i) => ({
        workOrder: `w${String(i)}`,
        arm: i % 2 === 0 ? 'a' : 'b',
      })),
    };
    await writeFile(path, JSON.stringify(full));
    const beforeFull = await readFile(path, 'utf8');
    const overflow = await run(['assign', '--trial', 'full', '--arms', 'a,b', '--work-order', 'extra'], dir);
    expect(overflow.code).toBe(1);
    expect(overflow.json).toMatchObject({ outcome: 'refused', reason: 'out-of-bounds' });
    expect(await readFile(path, 'utf8')).toBe(beforeFull);
    const listedFull = await run(['list', '--trial', 'full'], dir);
    expect(listedFull.code).toBe(0);
    expect((listedFull.json?.['assignments'] as unknown[]).length).toBe(TRIAL_MAX_ASSIGNMENTS);

    const longArm = 'a'.repeat(128);
    const longName = 'w'.repeat(128);
    const rows: { workOrder: string; arm: string }[] = [];
    const build = (items: readonly { workOrder: string; arm: string }[]): string => JSON.stringify({
      schemaVersion: 1,
      arms: [longArm],
      assignments: items,
    });
    for (;;) {
      const nextRow = {
        workOrder: `${String(rows.length).padStart(6, '0')}${longName}`.slice(0, 128),
        arm: longArm,
      };
      const candidate = [...rows, nextRow];
      if (rows.length >= TRIAL_MAX_ASSIGNMENTS || Buffer.byteLength(build(candidate), 'utf8') > TRIAL_MAX_BYTES) break;
      rows.push(nextRow);
    }
    const bigPath = trialFile(dir, 'big');
    const beforeBig = build(rows);
    expect(Buffer.byteLength(beforeBig, 'utf8')).toBeLessThanOrEqual(TRIAL_MAX_BYTES);
    expect(rows.length).toBeLessThan(TRIAL_MAX_ASSIGNMENTS);
    await writeFile(bigPath, beforeBig);
    const bigOverflow = await run(
      ['assign', '--trial', 'big', '--arms', longArm, '--work-order', `${'z'.repeat(128)}`],
      dir,
    );
    expect(bigOverflow.code).toBe(1);
    expect(bigOverflow.json).toMatchObject({ outcome: 'refused', reason: 'too-large' });
    expect(await readFile(bigPath, 'utf8')).toBe(beforeBig);
    const listedBig = await run(['list', '--trial', 'big'], dir);
    expect(listedBig.code).toBe(0);
  });

  it('refuses an over-long assignment list before the text is parsed', () => {
    const record = (count: number): string => JSON.stringify({
      schemaVersion: 1,
      arms: ['a', 'b'],
      assignments: Array.from({ length: count }, (_, index) => ({
        workOrder: `w${String(index)}`,
        arm: 'a',
      })),
    });
    const over = record(TRIAL_MAX_ASSIGNMENTS + 1);
    const at = record(TRIAL_MAX_ASSIGNMENTS);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(decodeTrialText(over)).toMatchObject({ ok: false, reason: 'out-of-bounds', path: 'assignments' });
      expect(parse).not.toHaveBeenCalled();
      // At the ceiling the text is parsed and the record is accepted, so the
      // refusal above is the bound and not a blanket one.
      expect(decodeTrialText(at)).toMatchObject({ ok: true });
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });

  it('reads the assignment bound from the raw text under any key spelling', () => {
    const items = Array.from({ length: TRIAL_MAX_ASSIGNMENTS + 1 }, (_, index) => (
      `{"workOrder":"w${String(index)}","arm":"a"}`
    )).join(',');
    const escaped = `{"schemaVersion":1,"arms":["a"],"\\u0061ssignments":[${items}]}`;
    const nested = `{"schemaVersion":1,"arms":["a"],"junk":[${items}]}`;
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(decodeTrialText(escaped)).toMatchObject({ ok: false, reason: 'out-of-bounds', path: 'assignments' });
      expect(parse).not.toHaveBeenCalled();
      // An array over the ceiling under any other name is refused before the
      // text is parsed as well.
      expect(decodeTrialText(nested)).toMatchObject({ ok: false, reason: 'out-of-bounds' });
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it('refuses an over-long assignment list in a --json argument before the text is parsed', async () => {
    const over = JSON.stringify({
      assignments: Array.from({ length: TRIAL_MAX_ASSIGNMENTS + 1 }, (_, index) => ({
        workOrder: `w${String(index)}`,
        arm: 'a',
      })),
    });
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const result = await run(
        ['assign', '--trial', 'alpha', '--arms', 'a,b', '--work-order', 'wo-1', '--json', over],
        dir,
      );
      expect(result.code).toBe(1);
      expect(result.json).toMatchObject({ outcome: 'refused', reason: 'out-of-bounds' });
      expect(parse.mock.calls.map(([text]) => text)).not.toContain(over);
    } finally {
      parse.mockRestore();
    }
    expect(await listFiles(dir)).toEqual([]);
  });

  it('refuses a malformed trial file and leaves it unchanged', async () => {
    await mkdir(join(dir, 'trials'), { recursive: true });
    const path = trialFile(dir, 'alpha');
    const malformed: readonly (readonly [string, string])[] = [
      ['{', 'invalid-text'],
      ['not json', 'invalid-text'],
      ['null', 'wrong-type'],
      ['[]', 'wrong-type'],
      ['{"schemaVersion":1,"arms":["a"],"assignments":[],"extra":1}', 'unknown-key'],
      ['{"schemaVersion":2,"arms":["a"],"assignments":[]}', 'wrong-type'],
      ['{"schemaVersion":1,"arms":["a"]}', 'missing-key'],
      ['{"schemaVersion":1,"arms":{"0":"a","length":1},"assignments":[]}', 'wrong-type'],
      ['{"schemaVersion":1,"arms":["a","b"],"assignments":[],"trial":"alpha"}', 'unknown-key'],
      ['{"schemaVersion":1,"arms":["a","b"],"assignments":[],"workOrder":"wo-1"}', 'unknown-key'],
      ['{"schemaVersion":1,"arms":["a","b"],"assignments":[{"workOrder":"wo-9","arm":"c"}]}', 'inconsistent-record'],
      ['{"schemaVersion":1,"arms":["a","b"],"assignments":[{"workOrder":"wo-1","arm":"a"},{"workOrder":"wo-1","arm":"b"}]}', 'inconsistent-record'],
      ['{"schemaVersion":1,"arms":["a","b","a"],"assignments":[]}', 'inconsistent-record'],
      ['{"schemaVersion":1,"arms":[],"assignments":[]}', 'inconsistent-record'],
    ];
    for (const [text, reason] of malformed) {
      await writeFile(path, text);
      const assigned = await run(['assign', '--trial', 'alpha', '--arms', 'a,b', '--work-order', 'wo-1'], dir);
      expect(assigned.code).toBe(1);
      expect(assigned.json).toEqual({ outcome: 'refused', reason });
      expect(await readFile(path, 'utf8')).toBe(text);
      const listed = await run(['list', '--trial', 'alpha'], dir);
      expect(listed.code).toBe(1);
      expect(listed.json).toEqual({ outcome: 'refused', reason });
      expect(await readFile(path, 'utf8')).toBe(text);
    }
    expect((await listFiles(join(dir, 'trials'))).filter((name) => name.includes('.tmp'))).toEqual([]);
  });

  it('refuses oversized, unknown and reserved input', async () => {
    // Every hostile case below is refused with a typed result ({ ok: false, reason, path }),
    // never a thrown error. Usage errors alone throw CliUsageError from trialCommand.
    const valid = { schemaVersion: 1, arms: ['a', 'b'], assignments: [] };
    const oversized = JSON.stringify({ ...valid, arms: ['a'.repeat(TRIAL_MAX_BYTES)] });
    expect(Buffer.byteLength(oversized, 'utf8')).toBeGreaterThan(TRIAL_MAX_BYTES);
    expect(decodeTrialText(oversized)).toMatchObject({ ok: false, reason: 'too-large' });

    const tooMany = JSON.stringify({
      ...valid,
      assignments: Array.from({ length: TRIAL_MAX_ASSIGNMENTS + 1 }, (_, i) => ({
        workOrder: `w${String(i)}`,
        arm: 'a',
      })),
    });
    expect(decodeTrialText(tooMany)).toMatchObject({ ok: false, reason: 'out-of-bounds', path: 'assignments' });

    const badTexts: readonly (readonly [string, string])[] = [
      ['{', 'invalid-text'],
      ['null', 'wrong-type'],
      [JSON.stringify({ schemaVersion: 1, arms: ['a'] }), 'missing-key'],
      [JSON.stringify({ ...valid, arms: 5 }), 'wrong-type'],
      [JSON.stringify({ ...valid, extra: 1 }), 'unknown-key'],
      ['{"schemaVersion":1,"arms":["a"],"assignments":[],"__proto__":1}', 'reserved-key'],
      ['{"schemaVersion":1,"arms":["a"],"assignments":[],"constructor":1}', 'reserved-key'],
      ['{"schemaVersion":1,"arms":["a"],"assignments":[],"prototype":1}', 'reserved-key'],
      [JSON.stringify({ ...valid, arms: { 0: 'a', length: 1 } }), 'wrong-type'],
    ];
    for (const [text, reason] of badTexts) {
      expect(decodeTrialText(text)).toMatchObject({ ok: false, reason });
    }

    const base = ['assign', '--trial', 'alpha', '--arms', 'a,b'];
    const withJson = (text: string): string[] => [...base, '--work-order', 'wo-1', '--json', text];
    const hostileArgv: readonly (readonly [readonly string[], string])[] = [
      [[...base, '--work-order', `w-${'x'.repeat(TRIAL_MAX_BYTES)}`], 'too-large'],
      [base, 'missing-key'],
      [withJson('{'), 'invalid-text'],
      [withJson('null'), 'wrong-type'],
      [withJson('{"unknown":1}'), 'unknown-key'],
      [withJson('{"__proto__":1}'), 'reserved-key'],
      [withJson('{"arms":{"0":"a","length":1}}'), 'wrong-type'],
    ];
    for (const [argv, reason] of hostileArgv) {
      const result = await run(argv, dir);
      expect(result.code).toBe(1);
      expect(result.json).toEqual({ outcome: 'refused', reason });
    }
    expect(await listFiles(dir)).toEqual([]);
  });

  it('lists the assignments of a stored trial and refuses an absent one', async () => {
    await run(['assign', '--trial', 'alpha', '--arms', 'a,b', '--work-order', 'wo-1'], dir);
    const listed = await run(['list', '--trial', 'alpha'], dir);
    expect(listed.code).toBe(0);
    expect(listed.json).toMatchObject({
      outcome: 'listed',
      trial: 'alpha',
      arms: ['a', 'b'],
      assignments: [{ workOrder: 'wo-1', arm: 'a' }],
    });
    const absent = await run(['list', '--trial', 'missing'], dir);
    expect(absent.code).toBe(1);
    expect(absent.json).toMatchObject({ outcome: 'refused', reason: 'trial-missing' });
  });

  it('refuses a trials folder that is a link or a file, before anything is written', async () => {
    const outside = join(dir, 'outside');
    const stateDir = join(dir, 'state');
    await mkdir(outside);
    await mkdir(stateDir);
    const trials = join(stateDir, 'trials');
    const place: readonly (() => Promise<void>)[] = [
      () => symlink(outside, trials),
      () => symlink(join(dir, 'absent'), trials),
      () => writeFile(trials, 'a file, not a folder'),
    ];
    for (const put of place) {
      await put();
      for (const argv of [assignArgs('wo-1'), ['list', '--trial', 'alpha']]) {
        const result = await run(argv, stateDir, PROBES);
        expect(result.code).toBe(1);
        expect(result.json).toEqual({ outcome: 'refused', reason: 'trials-dir-unsafe' });
      }
      await rm(trials);
    }
    expect(await listFiles(outside)).toEqual([]);
    expect((await listFiles(dir)).sort()).toEqual(['outside', 'state']);
  });

  it('refuses a trials folder that cannot be created with its own reason', async () => {
    await writeFile(join(dir, 'plain'), 'a file, not a folder');
    const result = await run(assignArgs('wo-1'), join(dir, 'plain'), PROBES);
    expect(result.code).toBe(1);
    expect(result.json).toEqual({ outcome: 'refused', reason: 'trials-dir-unavailable' });
  });

  it('runs through the command line with the state directory option', async () => {
    let out = '';
    const io: CliIo = { stdout: (text) => { out += text; }, stderr: () => undefined };
    const code = await runCli(
      ['--state-dir', dir, 'trial', 'assign', '--trial', 'alpha', '--arms', 'a,b', '--work-order', 'wo-1'],
      io,
    );
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ outcome: 'recorded', arm: 'a' });
    expect((await readStored(dir, 'alpha')).assignments).toEqual([{ workOrder: 'wo-1', arm: 'a' }]);
  });

  it('requires a state directory and rejects bad usage', async () => {
    const argv = ['assign', '--trial', 'alpha', '--arms', 'a,b', '--work-order', 'wo-1'];
    await expect(run(argv)).rejects.toThrow(CliUsageError);
    await expect(run(['list', '--trial', 'alpha'])).rejects.toThrow(CliUsageError);
    await expect(run(['bogus', '--trial', 'alpha'], dir)).rejects.toThrow(CliUsageError);
    expect(await listFiles(dir)).toEqual([]);
  });

  it('serialises concurrent assigns under the exclusive lock', async () => {
    const results = await Promise.all([
      run(['assign', '--trial', 'alpha', '--arms', 'a,b', '--work-order', 'wo-1'], dir),
      run(['assign', '--trial', 'alpha', '--arms', 'a,b', '--work-order', 'wo-2'], dir),
    ]);
    expect(results.map((result) => result.code)).toEqual([0, 0]);
    expect(results.map((result) => result.json?.['arm']).sort()).toEqual(['a', 'b']);
    expect((await readStored(dir, 'alpha')).assignments).toHaveLength(2);
    expect(await listFiles(join(dir, 'trials'))).toEqual(['alpha.json']);
  });
});
