import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  initialOwnerAlertStoreState,
  OWNER_ALERT_STATE_SCHEMA_VERSION,
  type OwnerAlertStoreState,
} from '../../../application/ports/out/OwnerAlertStatePort.out-port.js';
import {
  OWNER_ALERT_STATE_FILE,
  OWNER_ALERT_STATE_MAX_BYTES,
  OwnerAlertStateFileAdapter,
  type OwnerAlertStateFileAdapterOptions,
} from '../OwnerAlertStateFileAdapter.adapter.js';
import { LATER_OWNER_ALERT_TOPICS } from '../../../domain/owner-alert-plan.js';
import { withFileLock } from '../file-store.js';

const fresh = initialOwnerAlertStoreState();
const storePath = (stateDir: string): string => path.join(stateDir, OWNER_ALERT_STATE_FILE);

/** Put bytes where the store reads them, as a damaged or foreign file would be. */
async function writeStoreBytes(stateDir: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(storePath(stateDir)), { recursive: true });
  await fs.writeFile(storePath(stateDir), text, 'utf8');
}

/** The envelope of a healthy store, with the given root fields replaced. */
function envelope(root: Record<string, unknown> = {}): string {
  return JSON.stringify({ schemaVersion: 1, revision: 1, state: fresh, ...root });
}

/** The envelope of a store whose state holds the given fields. */
function stateEnvelope(fields: Record<string, unknown>): string {
  return envelope({ state: { ...fresh, ...fields } });
}

/** The envelope of a store whose planning state holds the given fields. */
function planEnvelope(fields: Record<string, unknown>): string {
  return stateEnvelope({ planState: { ...fresh.planState, ...fields } });
}

describe('OwnerAlertStateFileAdapter', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'owner-alert-state-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('returns initial state at revision 0 when the state file does not exist yet', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir });

    const result = await adapter.read();

    expect(result).toEqual({
      outcome: 'ok',
      revision: 0,
      state: initialOwnerAlertStoreState(),
    });
    await expect(fs.stat(storePath(dir))).rejects.toThrow();
  });

  it('reads back the exact pending claim and revision from a fresh adapter instance', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir });
    const state: OwnerAlertStoreState = {
      ...fresh,
      pendingClaim: {
        claimId: 'claim-17',
        kind: 'reminder',
        topics: ['runs-stopped', 'credit-low'],
        claimedAtIso: '2026-12-29T10:00:00.000Z',
      },
      consecutiveSendFailures: 2,
      lastFailureCode: 'send-failed',
      lastFailureAtIso: '2026-12-29T09:59:00.000Z',
      lastSuccessAtIso: '2026-12-29T09:00:00.000Z',
    };

    expect(await adapter.save(0, state)).toEqual({ outcome: 'saved', revision: 1 });

    const restarted = new OwnerAlertStateFileAdapter({ stateDir: dir });

    expect(await restarted.read()).toEqual({ outcome: 'ok', revision: 1, state });
  });

  it.each(LATER_OWNER_ALERT_TOPICS)('reads a file without the %s topic as one where it is not open', async (topic) => {
    const topics = { ...fresh.planState.topics } as Record<string, unknown>;
    delete topics[topic];
    await writeStoreBytes(dir, planEnvelope({ topics }));

    expect(await new OwnerAlertStateFileAdapter({ stateDir: dir }).read()).toEqual({ outcome: 'ok', revision: 1, state: fresh });
  });

  it.each(LATER_OWNER_ALERT_TOPICS)('writes the %s topic only while it says something', async (topic) => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir });
    const writtenTopics = async (): Promise<string[]> =>
      Object.keys(JSON.parse(await fs.readFile(storePath(dir), 'utf8')).state.planState.topics);
    const withHalt = (over: object): OwnerAlertStoreState => ({
      ...fresh,
      planState: {
        ...fresh.planState,
        topics: { ...fresh.planState.topics, [topic]: { ...fresh.planState.topics[topic], ...over } },
      },
    });

    const says = [
      { active: true },
      { announced: true },
      { firstEmptyAtIso: '2026-12-29T09:00:00.000Z' },
      { lastSentAtIso: '2026-12-29T09:00:00.000Z' },
    ];
    let revision = 0;
    for (const over of says) {
      expect(await adapter.save(revision, withHalt(over))).toEqual({ outcome: 'saved', revision: revision + 1 });
      revision += 1;
      expect(await writtenTopics()).toContain(topic);
      expect(await adapter.read()).toEqual({ outcome: 'ok', revision, state: withHalt(over) });
    }
    expect(await adapter.save(revision, withHalt({ unreadableStreak: 3 }))).toMatchObject({ outcome: 'saved' });
    expect(await writtenTopics()).not.toContain(topic);
    expect(await writtenTopics()).toHaveLength(Object.keys(fresh.planState.topics).length - LATER_OWNER_ALERT_TOPICS.length);
  });

  it('reads a file without the list of told holds as one where none was told', async () => {
    const planState: Record<string, unknown> = { ...fresh.planState };
    delete planState['toldHolds'];
    await writeStoreBytes(dir, envelope({ state: { ...fresh, planState } }));

    expect(await new OwnerAlertStateFileAdapter({ stateDir: dir }).read()).toEqual({ outcome: 'ok', revision: 1, state: fresh });
  });

  it('writes the list of told holds only while it names one', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir });
    const writtenPlan = async () => JSON.parse(await fs.readFile(storePath(dir), 'utf8')).state.planState;
    const told = { ...fresh, planState: { ...fresh.planState, toldHolds: ['00000000000000a1'] } };

    expect(await adapter.save(0, told)).toEqual({ outcome: 'saved', revision: 1 });
    expect((await writtenPlan()).toldHolds).toEqual(['00000000000000a1']);
    expect(await adapter.read()).toEqual({ outcome: 'ok', revision: 1, state: told });

    expect(await adapter.save(1, fresh)).toEqual({ outcome: 'saved', revision: 2 });
    expect(await writtenPlan()).not.toHaveProperty('toldHolds');
  });

  it('refuses a list of told holds that is malformed or too long and stores the longest one', async () => {
    const keys = Array.from({ length: 2_001 }, (_, number) => number.toString(16).padStart(16, '0'));
    for (const toldHolds of [null, 'x', ['acme/app#1'], [7], keys]) {
      await writeStoreBytes(dir, planEnvelope({ toldHolds }));
      expect(await new OwnerAlertStateFileAdapter({ stateDir: dir }).read()).toEqual({ outcome: 'unreadable', reason: 'invalid-schema' });
      await fs.rm(storePath(dir));
    }
    const longest = { ...fresh, planState: { ...fresh.planState, toldHolds: keys.slice(1) } };
    expect(await new OwnerAlertStateFileAdapter({ stateDir: dir }).save(0, longest)).toEqual({ outcome: 'saved', revision: 1 });
  });

  it('refuses stale expectedRevision saves with conflict and preserves the newer state', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir });
    const newer: OwnerAlertStoreState = { ...fresh, lastSuccessAtIso: '2026-12-29T09:00:00.000Z' };
    expect(await adapter.save(0, newer)).toEqual({ outcome: 'saved', revision: 1 });
    const bytesAfterSave = await fs.readFile(storePath(dir), 'utf8');

    const stale = await adapter.save(0, { ...fresh, lastSuccessAtIso: '2026-12-29T10:00:00.000Z' });

    expect(stale).toEqual({ outcome: 'conflict', currentRevision: 1 });
    expect(await fs.readFile(storePath(dir), 'utf8')).toBe(bytesAfterSave);
    expect(await adapter.read()).toEqual({ outcome: 'ok', revision: 1, state: newer });
  });

  it('reports damaged, wrong-version, oversized, and schema-invalid files as unreadable rather than empty', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir });
    const missingTopic = { ...fresh.planState.topics } as Record<string, unknown>;
    delete missingTopic['credit-low'];
    const badClaim = {
      claimId: 'claim 17',
      kind: 'reminder',
      topics: [],
      claimedAtIso: '2026-12-29T10:00:00.000Z',
    };
    const cases: readonly (readonly [string, string, string])[] = [
      ['corrupt json', '{ "schemaVersion": 1,', 'corrupt-json'],
      ['wrong version', envelope({ schemaVersion: 2 }), 'unknown-schema-version'],
      ['oversized', 'x'.repeat(OWNER_ALERT_STATE_MAX_BYTES + 1), 'file-too-large'],
      ['null root', 'null', 'invalid-schema'],
      ['missing revision', JSON.stringify({ schemaVersion: 1, state: fresh }), 'invalid-schema'],
      ['extra root key', envelope({ extra: true }), 'invalid-schema'],
      ['reserved root key', envelope({ ['__proto__']: 1 }), 'invalid-schema'],
      ['missing topic', planEnvelope({ topics: missingTopic }), 'invalid-schema'],
      ['array-like topics', planEnvelope({ topics: { length: 1, '0': {} } }), 'invalid-schema'],
      ['invalid pending claim', stateEnvelope({ pendingClaim: badClaim }), 'invalid-schema'],
      ['negative failure counter', stateEnvelope({ consecutiveSendFailures: -1 }), 'invalid-schema'],
    ];

    for (const [name, text, reason] of cases) {
      await writeStoreBytes(dir, text);

      expect(await adapter.read(), name).toEqual({ outcome: 'unreadable', reason });
    }

    await writeStoreBytes(dir, '{ "schemaVersion": 1,');

    expect(await adapter.save(0, fresh)).toEqual({ outcome: 'unreadable', reason: 'corrupt-json' });
    expect(await fs.readFile(storePath(dir), 'utf8')).toBe('{ "schemaVersion": 1,');
  });

  it('reports a file that outgrew the byte budget as too large even when its stat size is within it', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir });
    const validPrefix = envelope();
    await writeStoreBytes(dir, validPrefix);
    const storeFile = storePath(dir);
    await fs.truncate(storeFile, OWNER_ALERT_STATE_MAX_BYTES + 1);
    const prefixBytes = Buffer.byteLength(validPrefix, 'utf8');
    const realOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      if (args[0] !== storeFile) return handle;
      return {
        // The stat under-reports the file, as it would when the file grew
        // after it was measured; the bytes read are the whole file.
        stat: async () => ({ isFile: () => true, size: prefixBytes }),
        read: (buffer: Buffer, offset: number, length: number, position: number | null) =>
          handle.read(buffer, offset, length, position),
        close: () => handle.close(),
      } as unknown as Awaited<ReturnType<typeof fs.open>>;
    });
    try {
      expect(await adapter.read()).toEqual({ outcome: 'unreadable', reason: 'file-too-large' });
      expect(await adapter.save(0, fresh)).toEqual({ outcome: 'unreadable', reason: 'file-too-large' });
    } finally {
      openSpy.mockRestore();
    }
  });

  it('saves and reads back a state with 120 recent sends instead of refusing it', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir });
    const recentSentAtIsos = Array.from({ length: 120 }, (_unused, index) =>
      new Date(Date.UTC(2026, 11, 29, 10, index)).toISOString(),
    );
    const state: OwnerAlertStoreState = {
      ...fresh,
      planState: { ...fresh.planState, recentSentAtIsos },
    };

    expect(await adapter.save(0, state)).toEqual({ outcome: 'saved', revision: 1 });

    const restarted = new OwnerAlertStateFileAdapter({ stateDir: dir });

    expect(await restarted.read()).toEqual({ outcome: 'ok', revision: 1, state });
  });

  it('refuses times and dates on days the calendar does not have and accepts a leap day', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir });
    const withDays = (time: string, day: string | null): OwnerAlertStoreState => ({
      ...fresh,
      planState: { ...fresh.planState, recentSentAtIsos: [time], lastMorningLineDate: day },
    });
    const good = '2026-12-29T10:00:00.000Z';
    const refused: readonly (readonly [string, string | null])[] = [
      ['2026-02-30T10:00:00.000Z', null],
      ['2026-02-29T10:00:00+01:00', null],
      ['2026-04-31T10:00:00Z', null],
      [good, '2026-02-30'],
      [good, '2026-13-01'],
    ];

    for (const [time, day] of refused) {
      const { planState } = withDays(time, day);

      expect(await adapter.save(0, withDays(time, day)), `${time} ${day}`).toEqual({ outcome: 'invalid-input' });

      await writeStoreBytes(dir, stateEnvelope({ planState }));

      expect(await adapter.read(), `${time} ${day}`).toEqual({ outcome: 'unreadable', reason: 'invalid-schema' });

      await fs.rm(storePath(dir));
    }

    const leapDay = withDays('2028-02-29T23:30:00-05:00', '2028-02-29');

    expect(await adapter.save(0, leapDay)).toEqual({ outcome: 'saved', revision: 1 });
    expect(await adapter.read()).toEqual({ outcome: 'ok', revision: 1, state: leapDay });
  });

  it('refuses an invalid next state or expected revision and leaves the file unchanged', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir });
    const invalid = { outcome: 'invalid-input' };
    const overBudgetTimes = Array.from({ length: 12_000 }, () => '2026-12-29T10:00:00.000Z');
    expect(await adapter.save(0, fresh)).toEqual({ outcome: 'saved', revision: 1 });
    const bytesBefore = await fs.readFile(storePath(dir), 'utf8');

    expect(await adapter.save(-1, fresh)).toEqual(invalid);
    expect(await adapter.save(1.5, fresh)).toEqual(invalid);
    expect(await adapter.save(Number.MAX_SAFE_INTEGER, fresh)).toEqual(invalid);
    expect(await adapter.save(1, { ...fresh, consecutiveSendFailures: -1 })).toEqual(invalid);
    expect(await adapter.save(1, { ...fresh, lastFailureCode: 'Bad Code' })).toEqual(invalid);
    expect(
      await adapter.save(1, { ...fresh, planState: { ...fresh.planState, recentSentAtIsos: overBudgetTimes } }),
    ).toEqual(invalid);

    expect(await fs.readFile(storePath(dir), 'utf8')).toBe(bytesBefore);
  });

  it('reports lock-timeout from read and save while another holder keeps the lock', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir, lockTimeoutMs: 50 });
    const lockPath = `${storePath(dir)}.lock`;
    let release = (): void => undefined;
    let markHeld = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    const holding = withFileLock(lockPath, async () => {
      markHeld();
      await held;
    });
    await ready;

    const read = await adapter.read();
    const save = await adapter.save(0, fresh);

    expect(read).toEqual({ outcome: 'unreadable', reason: 'lock-timeout' });
    expect(save).toEqual({ outcome: 'write-failed', reason: 'lock-timeout' });

    release();
    await holding;
  });

  it('a read-only store reads without creating a folder, a file or a lock', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir, readOnly: true });
    const before = await fs.readdir(dir);

    expect(before).toEqual([]);

    expect(await adapter.read()).toEqual({
      outcome: 'ok',
      revision: 0,
      state: initialOwnerAlertStoreState(),
    });
    expect(await fs.readdir(dir)).toEqual([]);

    await writeStoreBytes(dir, envelope());

    expect(await adapter.read()).toEqual({ outcome: 'ok', revision: 1, state: fresh });
    expect(await fs.readdir(path.dirname(storePath(dir)))).toEqual(['state.json']);
  });

  it('a read-only store reports a damaged state file as unreadable without creating a lock or other file', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir, readOnly: true });
    const cases: readonly (readonly [string, string, string])[] = [
      ['corrupt json', '{damaged', 'corrupt-json'],
      ['invalid schema', envelope({ state: null }), 'invalid-schema'],
    ];

    for (const [name, text, reason] of cases) {
      await writeStoreBytes(dir, text);

      expect(await adapter.read(), name).toEqual({ outcome: 'unreadable', reason });
      expect(await fs.readFile(storePath(dir), 'utf8'), name).toBe(text);
      expect(await fs.readdir(path.dirname(storePath(dir))), name).toEqual(['state.json']);
    }
  });

  it('a read-only store answers while another holder keeps the lock', async () => {
    const lockPath = `${storePath(dir)}.lock`;
    let release = (): void => undefined;
    let markHeld = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    const holding = withFileLock(lockPath, async () => {
      markHeld();
      await held;
    });
    await ready;
    const lockBytes = await fs.readFile(lockPath, 'utf8');
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir, readOnly: true, lockTimeoutMs: 50 });

    const result = await adapter.read();
    const save = await adapter.save(0, fresh);

    expect(result).toEqual({ outcome: 'ok', revision: 0, state: initialOwnerAlertStoreState() });
    expect(save).toEqual({ outcome: 'write-failed', reason: 'io-error' });
    expect(await fs.readFile(lockPath, 'utf8')).toBe(lockBytes);

    release();
    await holding;
  });

  it('a read-only store refuses a save and leaves the file bytes unchanged', async () => {
    const writable = new OwnerAlertStateFileAdapter({ stateDir: dir });
    expect(await writable.save(0, fresh)).toEqual({ outcome: 'saved', revision: 1 });
    const bytesBefore = await fs.readFile(storePath(dir), 'utf8');
    const readOnly = new OwnerAlertStateFileAdapter({ stateDir: dir, readOnly: true });

    expect(await readOnly.save(1, { ...fresh, consecutiveSendFailures: 3 }))
      .toEqual({ outcome: 'write-failed', reason: 'io-error' });

    expect(await fs.readFile(storePath(dir), 'utf8')).toBe(bytesBefore);
    expect(await fs.readdir(path.dirname(storePath(dir)))).toEqual(['state.json']);
    expect(await readOnly.read()).toEqual({ outcome: 'ok', revision: 1, state: fresh });
  });

  it('keeps its state in its own alerts folder and refuses an empty state directory', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir });

    expect(await adapter.save(0, fresh)).toEqual({ outcome: 'saved', revision: 1 });

    expect(await fs.readdir(dir)).toEqual(['alerts']);
    const onDisk = JSON.parse(await fs.readFile(storePath(dir), 'utf8')) as {
      schemaVersion: number;
      revision: number;
    };
    expect(onDisk.schemaVersion).toBe(OWNER_ALERT_STATE_SCHEMA_VERSION);
    expect(onDisk.revision).toBe(1);
    expect(() => new OwnerAlertStateFileAdapter({ stateDir: '' })).toThrow(TypeError);
    expect(() => new OwnerAlertStateFileAdapter({ stateDir: '   ' })).toThrow(TypeError);
  });

  it('refuses a symlink at the state file path on read and does not follow it on save', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir });
    const targetPath = path.join(dir, 'target.txt');
    const targetBytes = 'do not touch';
    await fs.writeFile(targetPath, targetBytes, 'utf8');
    await fs.mkdir(path.dirname(storePath(dir)), { recursive: true });
    await fs.symlink(targetPath, storePath(dir));

    expect(await adapter.read()).toEqual({ outcome: 'unreadable', reason: 'io-error' });
    expect(await adapter.save(0, fresh)).toEqual({ outcome: 'unreadable', reason: 'io-error' });

    expect(await fs.readFile(targetPath, 'utf8')).toBe(targetBytes);
    expect((await fs.lstat(storePath(dir))).isSymbolicLink()).toBe(true);
  });

  it('creates the state file with mode 0600', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir });

    expect(await adapter.save(0, fresh)).toEqual({ outcome: 'saved', revision: 1 });

    const stat = await fs.stat(storePath(dir));
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it('returns write-failed when the alerts directory is not writable', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir });
    const alertsDir = path.dirname(storePath(dir));
    await fs.mkdir(alertsDir, { recursive: true });
    await fs.chmod(alertsDir, 0o500);
    const realOpen = fs.open.bind(fs);
    // Root bypasses the mode bits, so refuse the temp-file create explicitly.
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (target, ...rest) => {
      if (typeof target === 'string' && target.startsWith(alertsDir) && target.endsWith('.tmp')) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return realOpen(target, ...rest);
    });

    try {
      expect(await adapter.save(0, fresh)).toEqual({ outcome: 'write-failed', reason: 'io-error' });
      await expect(fs.stat(storePath(dir))).rejects.toThrow();
    } finally {
      openSpy.mockRestore();
      await fs.chmod(alertsDir, 0o700);
    }
  });

  it('rejects reserved keys nested below the root as invalid-schema', async () => {
    const adapter = new OwnerAlertStateFileAdapter({ stateDir: dir });
    const base = stateEnvelope({});

    for (const key of ['__proto__', 'constructor', 'prototype'] as const) {
      await writeStoreBytes(dir, base.replace('"topics":', `"${key}":{},"topics":`));

      expect(await adapter.read(), key).toEqual({ outcome: 'unreadable', reason: 'invalid-schema' });
    }
  });

  it('refuses a non-string state directory and a lock timeout outside its bounds with a TypeError', () => {
    const build = (options: OwnerAlertStateFileAdapterOptions): (() => unknown) => () =>
      new OwnerAlertStateFileAdapter(options);
    expect(build({ stateDir: 42 as unknown as string })).toThrow(TypeError);
    expect(build({ stateDir: dir, lockTimeoutMs: 0 })).toThrow(TypeError);
    expect(build({ stateDir: dir, lockTimeoutMs: 60_001 })).toThrow(TypeError);
  });
});
