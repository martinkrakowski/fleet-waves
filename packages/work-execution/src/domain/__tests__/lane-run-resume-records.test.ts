import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { LaneRun, readLaneRunRecord } from '../entities/LaneRun.js';
import type { LaneRunRecord } from '../lane-run-records.js';
import { LaneRunRepositoryAdapter } from '../../infrastructure/adapters/LaneRunRepositoryAdapter.adapter.js';
import type { IsProxy } from '@fleet/shared';

const RUN_ID = 'run-01JB0000000000000000000000';
const OTHER_RUN_ID = 'run-01JB0000000000000000000003';
const RESUMED_FROM = 'run-01JB0000000000000000000001';
const OTHER_RESUMED_FROM = 'run-01JB0000000000000000000002';

const NOW = '2026-10-27T10:00:00.000Z';
const IN_2_MIN = '2026-10-27T10:02:00.000Z';
const ACQUIRE = { holderId: 'driver-example-1', observedFence: 0, leaseUntilIso: IN_2_MIN, nowIso: NOW };
const HOLD = { holderId: 'driver-example-1', fence: 1, nowIso: NOW };

function validRun(overrides: Partial<LaneRunRecord> = {}): LaneRunRecord {
  return {
    version: 1,
    runId: RUN_ID,
    workOrderId: 'wo-example-1',
    tier: 2,
    seatPlanRef: 'a'.repeat(64),
    cursors: { 'first-pass': 0, fix: null, review: null },
    round: 0,
    attemptIds: ['attempt-example-1'],
    prNumber: null,
    parked: null,
    parkCount: 0,
    lease: null,
    revision: 1,
    runPolicyRevision: 'policy-example-1',
    schemaVersion: 1,
    ...overrides,
  };
}

function baseInput(): Record<string, unknown> {
  const base: Record<string, unknown> = { ...validRun() };
  delete base.schemaVersion;
  return base;
}

describe('LaneRun resumedFromRunId', () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  it('preserves resumedFromRunId across LaneRun create, readStoredRecord, and repository save', async () => {
    const record = validRun({ resumedFromRunId: RESUMED_FROM });
    const created = LaneRun.create(record);
    expect(created.success).toBe(true);
    if (!created.success) return;
    expect(created.value.getResumedFromRunId()).toBe(RESUMED_FROM);
    expect(created.value.toRecord()).toEqual(record);

    const other = validRun({ runId: OTHER_RUN_ID, resumedFromRunId: OTHER_RESUMED_FROM });
    const createdOther = LaneRun.create(other);
    expect(createdOther.success).toBe(true);
    if (!createdOther.success) return;
    expect(createdOther.value.getResumedFromRunId()).toBe(OTHER_RESUMED_FROM);
    expect(createdOther.value.toRecord()).toEqual(other);

    const legacy = LaneRun.create(validRun());
    expect(legacy.success).toBe(true);
    if (!legacy.success) return;
    expect(legacy.value.getResumedFromRunId()).toBeUndefined();
    expect(Object.hasOwn(legacy.value.toRecord(), 'resumedFromRunId')).toBe(false);

    const stored = readLaneRunRecord(record);
    expect(stored).toEqual({ ok: true, record: { ...record, schemaVersion: 1 } });
    if (!stored.ok) return;
    expect(stored.record.resumedFromRunId).toBe(RESUMED_FROM);
    const storedLegacy = readLaneRunRecord(validRun());
    expect(storedLegacy.ok).toBe(true);
    if (!storedLegacy.ok) return;
    expect(Object.hasOwn(storedLegacy.record, 'resumedFromRunId')).toBe(false);

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-lane-run-resume-'));
    tempDirs.push(tempDir);
    const adapters = [
      new LaneRunRepositoryAdapter(),
      new LaneRunRepositoryAdapter({ stateDir: tempDir }),
    ];
    for (const adapter of adapters) {
      const createdResult = await adapter.create(record);
      expect(createdResult.outcome).toBe('saved');
      if (createdResult.outcome !== 'saved') return;
      expect(createdResult.record.resumedFromRunId).toBe(RESUMED_FROM);
      expect((await adapter.get(RUN_ID))?.resumedFromRunId).toBe(RESUMED_FROM);

      const acquired = await adapter.acquireLease(RUN_ID, ACQUIRE);
      expect(acquired.outcome).toBe('saved');
      const current = await adapter.get(RUN_ID);
      if (current === null) throw new Error('expected stored run');
      const savedResult = await adapter.save({ ...current, revision: current.revision + 1 }, HOLD);
      expect(savedResult.outcome).toBe('saved');
      if (savedResult.outcome !== 'saved') return;
      expect(savedResult.record.resumedFromRunId).toBe(RESUMED_FROM);
      const reread = await adapter.get(RUN_ID);
      expect(reread?.resumedFromRunId).toBe(RESUMED_FROM);
      expect(reread?.revision).toBe(2);
    }

    const reloaded = await new LaneRunRepositoryAdapter({ stateDir: tempDir }).get(RUN_ID);
    expect(reloaded?.resumedFromRunId).toBe(RESUMED_FROM);
  });

  it('refuses self-referential or malformed resumedFromRunId on LaneRun', () => {
    const malformed: unknown[] = [
      RUN_ID,
      '',
      'run-XYZZY',
      'run-01JB000000000000000000000',
      'not-a-run-id',
      null,
      42,
      true,
      [],
      {},
      undefined,
    ];
    for (const resumedFromRunId of malformed) {
      const input = { ...baseInput(), resumedFromRunId };
      const result = LaneRun.create(input);
      expect(result).toMatchObject({ success: false, code: 'invalid' });
      if (result.success) return;
      expect(result.error).toBeInstanceOf(Error);
      expect(result.error.message).toBe('LaneRun resumedFromRunId must be another run- id');
      expect(readLaneRunRecord(input)).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('refuses saving a LaneRun with a changed resumedFromRunId', async () => {
    const adapter = new LaneRunRepositoryAdapter();
    await adapter.create(validRun({ resumedFromRunId: RESUMED_FROM }));
    await adapter.acquireLease(RUN_ID, ACQUIRE);
    const stored = await adapter.get(RUN_ID);
    if (stored === null) throw new Error('expected stored run');

    const changed = await adapter.save(
      { ...stored, resumedFromRunId: OTHER_RESUMED_FROM, revision: stored.revision + 1 },
      HOLD,
    );
    expect(changed).toEqual({ outcome: 'refused', reason: 'identity-changed' });

    const withoutField = { ...stored };
    delete withoutField.resumedFromRunId;
    const dropped = await adapter.save({ ...withoutField, revision: stored.revision + 1 }, HOLD);
    expect(dropped).toEqual({ outcome: 'refused', reason: 'identity-changed' });

    const afterRefusals = await adapter.get(RUN_ID);
    expect(afterRefusals?.resumedFromRunId).toBe(RESUMED_FROM);
    expect(afterRefusals?.revision).toBe(1);

    const unchanged = await adapter.save({ ...stored, revision: stored.revision + 1 }, HOLD);
    expect(unchanged.outcome).toBe('saved');
    if (unchanged.outcome !== 'saved') return;
    expect(unchanged.record.resumedFromRunId).toBe(RESUMED_FROM);

    const plainAdapter = new LaneRunRepositoryAdapter();
    await plainAdapter.create(validRun());
    await plainAdapter.acquireLease(RUN_ID, ACQUIRE);
    const plain = await plainAdapter.get(RUN_ID);
    if (plain === null) throw new Error('expected stored run');
    const added = await plainAdapter.save(
      { ...plain, resumedFromRunId: RESUMED_FROM, revision: plain.revision + 1 },
      HOLD,
    );
    expect(added).toEqual({ outcome: 'refused', reason: 'identity-changed' });
    const plainAfter = await plainAdapter.get(RUN_ID);
    expect(Object.hasOwn(plainAfter ?? {}, 'resumedFromRunId')).toBe(false);
  });

  it('refuses hostile runtime inputs on LaneRun with resumedFromRunId', () => {
    const isProxy: IsProxy = types.isProxy;
    const expectCreateRefusal = (input: unknown, detector?: IsProxy): void => {
      const result = LaneRun.create(input, detector);
      expect(result).toMatchObject({ success: false, code: 'invalid' });
      if (result.success) return;
      expect(result.error).toBeInstanceOf(Error);
    };
    const expectStoredRefusal = (input: unknown): void => {
      expect(LaneRun.readStoredRecord(input)).toEqual({ ok: false, reason: 'malformed' });
    };

    for (const input of [null, undefined]) {
      expectCreateRefusal(input);
      expectStoredRefusal(input);
    }

    for (const attemptIds of [
      42,
      'attempt-example-1',
      { not: 'an array' },
      { 0: 'attempt-example-1', length: 1 },
      { 0: 'attempt-example-1', length: Number.MAX_SAFE_INTEGER },
      new Array<string>(1_000_000),
    ]) {
      const input = { ...baseInput(), resumedFromRunId: RESUMED_FROM, attemptIds };
      expectCreateRefusal(input);
      expectStoredRefusal(input);
    }

    const sparseAttempts = new Array<string>(2);
    sparseAttempts[1] = 'attempt-example-1';
    const sparseInput = { ...baseInput(), resumedFromRunId: RESUMED_FROM, attemptIds: sparseAttempts };
    expectCreateRefusal(sparseInput);
    expectStoredRefusal(sparseInput);

    const wrongPrimitives: Record<string, unknown>[] = [
      { ...baseInput(), resumedFromRunId: 42 },
      { ...baseInput(), resumedFromRunId: true },
      { ...baseInput(), resumedFromRunId: RESUMED_FROM, runId: 42 },
      { ...baseInput(), resumedFromRunId: RESUMED_FROM, revision: '1' },
      { ...baseInput(), resumedFromRunId: RESUMED_FROM, tier: '2' },
    ];
    for (const input of wrongPrimitives) {
      expectCreateRefusal(input);
      expectStoredRefusal(input);
    }

    let getterCalls = 0;
    for (const key of ['resumedFromRunId', 'runId']) {
      const withGetter = { ...baseInput(), resumedFromRunId: RESUMED_FROM };
      Object.defineProperty(withGetter, key, {
        enumerable: true,
        configurable: true,
        get() {
          getterCalls += 1;
          throw new Error('getter invoked');
        },
      });
      expectCreateRefusal(withGetter);
      expectStoredRefusal(withGetter);
    }
    expect(getterCalls).toBe(0);

    let trapCalls = 0;
    const trap = (): never => {
      trapCalls += 1;
      throw new Error('trap invoked');
    };
    const proxied = new Proxy(
      { ...baseInput(), resumedFromRunId: RESUMED_FROM },
      {
        get: trap,
        set: trap,
        has: trap,
        deleteProperty: trap,
        ownKeys: trap,
        defineProperty: trap,
        getOwnPropertyDescriptor: trap,
        getPrototypeOf: trap,
        setPrototypeOf: trap,
        preventExtensions: trap,
        isExtensible: trap,
      },
    );
    expectCreateRefusal(proxied, isProxy);
    expect(trapCalls).toBe(0);
    expectStoredRefusal(proxied);

    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluting = { ...baseInput(), resumedFromRunId: RESUMED_FROM };
      Object.defineProperty(polluting, key, {
        value: 'polluted',
        enumerable: true,
        writable: true,
        configurable: true,
      });
      const result = LaneRun.create(polluting);
      expect(result).toMatchObject({ success: false, code: 'invalid' });
      if (result.success) return;
      expect(result.error.message).toBe('LaneRun has an unknown key');
      expectStoredRefusal(polluting);
    }

    const measured = { ...baseInput(), resumedFromRunId: RESUMED_FROM };
    const ownKeysSpy = vi.spyOn(Reflect, 'ownKeys');
    try {
      const result = LaneRun.create(measured);
      expect(result.success).toBe(true);
      expect(ownKeysSpy.mock.calls.filter(([target]) => target === measured)).toHaveLength(1);
    } finally {
      ownKeysSpy.mockRestore();
    }

    const large: Record<string, unknown> = { ...baseInput(), resumedFromRunId: RESUMED_FROM };
    for (let index = 0; index < 20_000; index += 1) {
      large[`extra-${String(index)}`] = index;
    }
    const largeOwnKeysSpy = vi.spyOn(Reflect, 'ownKeys');
    try {
      expectCreateRefusal(large);
      expect(largeOwnKeysSpy.mock.calls.filter(([target]) => target === large)).toHaveLength(1);
    } finally {
      largeOwnKeysSpy.mockRestore();
    }
  });
});
