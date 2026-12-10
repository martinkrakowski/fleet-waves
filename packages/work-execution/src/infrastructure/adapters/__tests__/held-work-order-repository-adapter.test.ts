import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';

import { DEFAULT_PLAIN_DATA_LIMITS, snapshotPlainData } from '@fleet/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  computeRegisterWorkOrderRequestDigest,
  MAX_OWNED_PATHS,
  MAX_REPO_REL_PATH_LENGTH,
  overlapPathCode,
  pureSha256Hex,
  validateHeldWorkOrderRecord,
  type HeldWorkOrderRecord,
  type HeldWorkOrderRequestSnapshot,
} from '../../../domain/held-work-order.js';
import { STORE_FILE_MAX_BYTES } from '../file-store.js';
import {
  HELD_WORK_ORDERS_FILE,
  HeldWorkOrderRepositoryAdapter,
  duplicateHeldWorkOrderKeyError,
} from '../HeldWorkOrderRepositoryAdapter.adapter.js';
import { WORK_EXECUTION_STATE_FILES } from '../state-files.js';

const REQUEST: HeldWorkOrderRequestSnapshot = {
  projectId: 'proj-1',
  taskId: 'task-1',
  laneId: 'lane-1',
  repository: 'acme/fleet',
  baseCommit: '1111111111111111111111111111111111111111',
  ownedPaths: ['packages/a/src'],
  policyRevision: 'rev-1',
  risk: 'high',
  baseBranch: 'main',
  prerequisiteWorkOrderIds: [],
};

function intentRecord(overrides: Partial<HeldWorkOrderRecord> = {}): HeldWorkOrderRecord {
  const workOrderId = overrides.workOrderId ?? 'wo-1';
  const briefRequestRef = overrides.briefRequestRef === undefined ? 'brief-req-01' : overrides.briefRequestRef;
  const requestDigest =
    overrides.requestDigest ?? computeRegisterWorkOrderRequestDigest(workOrderId, REQUEST, briefRequestRef);
  return {
    version: 1,
    stage: 'intent',
    intentId: overrides.intentId ?? `hold-${requestDigest.slice(0, 24)}`,
    workOrderId,
    requestDigest,
    briefRequestRef,
    blockerKind: 'open-pr',
    blockerId: '42',
    pathCode: overlapPathCode('packages/a/src'),
    heldAtIso: '2026-11-07T10:00:00.000Z',
    ...overrides,
  };
}

describe('pure SHA-256 and the canonical request digest', () => {
  it('matches node:crypto for ASCII, multi-block and non-ASCII input', () => {
    for (const text of ['', 'abc', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'y'.repeat(1000), 'héllo ✓ 😀 \ud800']) {
      expect(pureSha256Hex(text)).toBe(createHash('sha256').update(text, 'utf8').digest('hex'));
    }
  });

  it('is stable across timestamps and sensitive to every request field', () => {
    const base = computeRegisterWorkOrderRequestDigest('wo-1', REQUEST, null);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(computeRegisterWorkOrderRequestDigest('wo-1', { ...REQUEST }, null)).toBe(base);
    expect(computeRegisterWorkOrderRequestDigest('wo-2', REQUEST, null)).not.toBe(base);
    expect(computeRegisterWorkOrderRequestDigest('wo-1', REQUEST, 'brief-req-01')).not.toBe(base);
    expect(computeRegisterWorkOrderRequestDigest('wo-1', { ...REQUEST, ownedPaths: ['packages/b'] }, null)).not.toBe(base);
    expect(computeRegisterWorkOrderRequestDigest('wo-1', { ...REQUEST, risk: 'standard' }, null)).not.toBe(base);
  });
});

describe('validateHeldWorkOrderRecord', () => {
  it('accepts a valid record and rejects a tampered digest, path code or secret-shaped field', () => {
    const record = intentRecord();
    expect(validateHeldWorkOrderRecord(record)).toEqual(record);
    expect(validateHeldWorkOrderRecord({ ...record, requestDigest: 'not-hex' })).toBeNull();
    expect(validateHeldWorkOrderRecord({ ...record, pathCode: 'path-xyz' })).toBeNull();
    expect(validateHeldWorkOrderRecord({ ...record, heldAtIso: '2026-11-07' })).toBeNull();
    expect(validateHeldWorkOrderRecord({ ...record, blockerKind: 'open-pr', blockerId: '0' })).toBeNull();
    expect(validateHeldWorkOrderRecord({ ...record, extra: true })).toBeNull();
    expect(validateHeldWorkOrderRecord({ ...record, request: REQUEST }, types.isProxy)).toEqual({ ...record, request: REQUEST });
    expect(validateHeldWorkOrderRecord(null)).toBeNull();
    expect(validateHeldWorkOrderRecord('text')).toBeNull();
  });

  it('a legacy held record without request serialises no owned path, taskId, laneId or policyRevision, and a record carrying request keeps it through JSON', () => {
    const record = intentRecord();
    const json = JSON.stringify(record);
    expect(json).not.toContain('packages/a/src');
    expect(json).not.toContain('task-1');
    expect(json).not.toContain('lane-1');
    expect(json).not.toContain('ownedPaths');
    expect(json).not.toContain('taskId');
    expect(json).not.toContain('laneId');
    expect(json).not.toContain('policyRevision');
    expect(Object.hasOwn(validateHeldWorkOrderRecord(JSON.parse(json), types.isProxy)!, 'request')).toBe(false);
    const withRequest = intentRecord({ request: REQUEST });
    const restored = validateHeldWorkOrderRecord(JSON.parse(JSON.stringify(withRequest)), types.isProxy);
    expect(restored).toStrictEqual(withRequest);
    expect(restored?.request).toStrictEqual(REQUEST);
  });

  it('refuses a getter without throwing', () => {
    const record = intentRecord();
    const hostile = { ...record };
    Object.defineProperty(hostile, 'workOrderId', {
      enumerable: true,
      get() {
        throw new Error('hostile');
      },
    });
    expect(validateHeldWorkOrderRecord(hostile)).toBeNull();
  });

  const SECRET = 'ghp_' + 'a'.repeat(36);
  const withFields = (fields: Record<string, unknown>): unknown => ({ ...intentRecord(), ...fields });
  const withRequestFields = (fields: Record<string, unknown>): unknown =>
    withFields({ request: { ...REQUEST, ...fields } });

  it('accepts a held record carrying request and returns an independent copy of it', () => {
    const input = intentRecord({ request: { ...REQUEST, ownedPaths: ['packages/a/src'] } });
    const result = validateHeldWorkOrderRecord(input, types.isProxy);
    expect(result).toStrictEqual(input);
    expect(result).not.toBe(input);
    (input.request!.ownedPaths as string[]).push('packages/evil');
    expect(result?.request?.ownedPaths).toStrictEqual(['packages/a/src']);
  });

  it('refuses null and undefined held records and request snapshots', () => {
    expect(validateHeldWorkOrderRecord(null, types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(undefined, types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withFields({ request: null }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withFields({ request: undefined }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withFields({ request: [] }), types.isProxy)).toBeNull();
  });

  it('refuses non-array ownedPaths or prerequisiteWorkOrderIds', () => {
    expect(validateHeldWorkOrderRecord(withRequestFields({ ownedPaths: 'packages/a/src' }), types.isProxy)).toBeNull();
    expect(
      validateHeldWorkOrderRecord(withRequestFields({ ownedPaths: { length: 1, 0: 'packages/a/src' } }), types.isProxy),
    ).toBeNull();
    expect(validateHeldWorkOrderRecord(withRequestFields({ prerequisiteWorkOrderIds: 'wo-0' }), types.isProxy)).toBeNull();
    expect(
      validateHeldWorkOrderRecord(withRequestFields({ prerequisiteWorkOrderIds: { length: 1, 0: 'wo-0' } }), types.isProxy),
    ).toBeNull();
    expect(validateHeldWorkOrderRecord(withRequestFields({}), types.isProxy)).not.toBeNull();
  });

  it('refuses sparse array in request.ownedPaths', () => {
    const sparseOwned = new Array<string>(2);
    sparseOwned[0] = 'packages/a/src';
    const sparsePrerequisites = new Array<string>(2);
    sparsePrerequisites[0] = 'wo-0';
    expect(snapshotPlainData(sparseOwned, types.isProxy).ok).toBe(false);
    expect(snapshotPlainData(sparseOwned, types.isProxy)).toMatchObject({ reason: 'sparse-array' });
    expect(validateHeldWorkOrderRecord(withRequestFields({ ownedPaths: sparseOwned }), types.isProxy)).toBeNull();
    expect(
      validateHeldWorkOrderRecord(withRequestFields({ prerequisiteWorkOrderIds: sparsePrerequisites }), types.isProxy),
    ).toBeNull();
  });

  it('refuses wrong primitive types in held record and request', () => {
    expect(validateHeldWorkOrderRecord(withFields({ workOrderId: 42 }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withFields({ version: '1' }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withRequestFields({ projectId: 7 }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withRequestFields({ repository: 42 }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withRequestFields({ risk: 1 }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withRequestFields({ supersedesWorkOrderId: 5 }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withRequestFields({ pullRequestTitle: 9 }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withRequestFields({ planRef: 'plan-1' }), types.isProxy)).toBeNull();
  });

  it('refuses throwing getter in held record or request without invoking it', () => {
    let calls = 0;
    const hostileRecord = { ...intentRecord() };
    Object.defineProperty(hostileRecord, 'workOrderId', {
      enumerable: true,
      get() {
        calls += 1;
        throw new Error('hostile');
      },
    });
    const hostileRequest = { ...REQUEST };
    Object.defineProperty(hostileRequest, 'projectId', {
      enumerable: true,
      get() {
        calls += 1;
        throw new Error('hostile');
      },
    });
    expect(validateHeldWorkOrderRecord(hostileRecord, types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withFields({ request: hostileRequest }), types.isProxy)).toBeNull();
    expect(calls).toBe(0);
  });

  it('refuses a Proxy wrapping a valid held record or request', () => {
    let traps = 0;
    const counting: ProxyHandler<object> = {
      get(t, key) {
        traps += 1;
        return Reflect.get(t, key);
      },
      ownKeys(t) {
        traps += 1;
        return Reflect.ownKeys(t);
      },
      getOwnPropertyDescriptor(t, key) {
        traps += 1;
        return Reflect.getOwnPropertyDescriptor(t, key);
      },
      getPrototypeOf(t) {
        traps += 1;
        return Reflect.getPrototypeOf(t);
      },
    };
    const proxyRecord = new Proxy(intentRecord({ request: REQUEST }), counting);
    expect(validateHeldWorkOrderRecord(proxyRecord, types.isProxy)).toBeNull();
    const proxyRequest = new Proxy(REQUEST, counting);
    expect(validateHeldWorkOrderRecord(withFields({ request: proxyRequest }), types.isProxy)).toBeNull();
    expect(traps).toBe(0);
  });

  it('refuses array-like object with enormous length', () => {
    const big = new Array<string>(DEFAULT_PLAIN_DATA_LIMITS.maxArrayLength + 1).fill('packages/a/src');
    expect(snapshotPlainData(big, types.isProxy)).toMatchObject({ reason: 'too-many-items' });
    expect(validateHeldWorkOrderRecord(withRequestFields({ ownedPaths: big }), types.isProxy)).toBeNull();
    const arrayLike = Object.setPrototypeOf({ length: Number.MAX_SAFE_INTEGER, 0: 'packages/a/src' }, Array.prototype);
    expect(snapshotPlainData(arrayLike, types.isProxy)).toMatchObject({ reason: 'not-plain' });
    expect(validateHeldWorkOrderRecord(withRequestFields({ ownedPaths: arrayLike }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withRequestFields({ ownedPaths: { length: Number.MAX_SAFE_INTEGER } }), types.isProxy)).toBeNull();
  });

  it('refuses prototype-polluting keys in held record and request', () => {
    const polluted = (target: object, key: string): object =>
      Object.defineProperty({ ...target }, key, { value: 'polluted', enumerable: true, writable: true, configurable: true });
    expect(validateHeldWorkOrderRecord(withRequestFields({}), types.isProxy)).not.toBeNull();
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(validateHeldWorkOrderRecord(polluted(intentRecord({ request: REQUEST }), key), types.isProxy)).toBeNull();
      expect(validateHeldWorkOrderRecord(withRequestFields({ [key]: 'polluted' }), types.isProxy)).toBeNull();
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('refuses secret-shaped, extra-key, invalid-risk, invalid-title and invalid-path request fields', () => {
    expect(validateHeldWorkOrderRecord(withRequestFields({ taskId: SECRET }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withRequestFields({ extra: 'x' }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withRequestFields({ risk: 'critical' }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withRequestFields({ pullRequestTitle: `title ${SECRET}` }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withRequestFields({ pullRequestTitle: ' padded ' }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withRequestFields({ ownedPaths: ['../escape'] }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withRequestFields({ prerequisiteWorkOrderIds: [SECRET] }), types.isProxy)).toBeNull();
    expect(validateHeldWorkOrderRecord(withRequestFields({ pullRequestTitle: 'Fleet pull request' }), types.isProxy)).not.toBeNull();
  });

  it('persists owned paths in the normalized form screenRepoRelativePath returns, so re-registration keeps the request digest', () => {
    const restored = validateHeldWorkOrderRecord(
      withRequestFields({ ownedPaths: ['packages/a/src/', ' packages/b//'] }),
      types.isProxy,
    );
    expect(restored?.request?.ownedPaths).toStrictEqual(['packages/a/src', 'packages/b']);
  });

  it('accepts the full owned-path bound and refuses one path past it', () => {
    const full = Array.from({ length: MAX_OWNED_PATHS }, (_, index) => `packages/p${index}`);
    expect(validateHeldWorkOrderRecord(withRequestFields({ ownedPaths: full }), types.isProxy)?.request?.ownedPaths).toStrictEqual(full);
    expect(validateHeldWorkOrderRecord(withRequestFields({ ownedPaths: [...full, 'packages/extra'] }), types.isProxy)).toBeNull();
  });
});

describe('HeldWorkOrderRepositoryAdapter', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-held-work-orders-'));
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => undefined);
  });

  const filePath = () => path.join(stateDir, HELD_WORK_ORDERS_FILE);

  it.each(['file', 'memory'])('keeps request through an intent-to-held round trip in %s mode', async (mode) => {
    const adapter = new HeldWorkOrderRepositoryAdapter(mode === 'file' ? { stateDir } : undefined);
    const record = intentRecord({ request: REQUEST });
    expect(await adapter.recordHoldIntent(record)).toStrictEqual({ outcome: 'recorded', record });
    const completed = await adapter.completeHoldIntent({
      intentId: record.intentId,
      workOrderId: 'wo-1',
      requestDigest: record.requestDigest,
    });
    expect(completed).toStrictEqual({ outcome: 'held', record: { ...record, stage: 'held' } });
    expect(await adapter.listHeldWorkOrders()).toStrictEqual({
      outcome: 'ok',
      records: [{ ...record, stage: 'held' }],
    });
    if (mode === 'file') {
      const onDisk = JSON.parse(await fs.readFile(filePath(), 'utf8')) as Record<string, unknown>[];
      expect(onDisk[0]).toMatchObject({ stage: 'held', request: REQUEST });
    }
  });

  it.each(['file', 'memory'])('round-trips an intent to held in %s mode', async (mode) => {
    const adapter = new HeldWorkOrderRepositoryAdapter(mode === 'file' ? { stateDir } : undefined);
    const record = intentRecord();
    expect(await adapter.recordHoldIntent(record)).toEqual({ outcome: 'recorded', record });
    expect(await adapter.findByWorkOrderId('wo-1')).toEqual({ outcome: 'found', record });
    const completed = await adapter.completeHoldIntent({
      intentId: record.intentId,
      workOrderId: 'wo-1',
      requestDigest: record.requestDigest,
    });
    expect(completed).toEqual({ outcome: 'held', record: { ...record, stage: 'held' } });
    expect(await adapter.findByIntentId(record.intentId)).toEqual({
      outcome: 'found',
      record: { ...record, stage: 'held' },
    });
    expect(await adapter.listHeldWorkOrders()).toEqual({ outcome: 'ok', records: [{ ...record, stage: 'held' }] });
    if (mode === 'file') {
      const descriptor = WORK_EXECUTION_STATE_FILES.find((entry) => entry.basename === HELD_WORK_ORDERS_FILE)!;
      const bytes = await fs.readFile(filePath());
      expect(descriptor.inspect(bytes)).toEqual({ status: 'ok', recordCount: 1, schemaVersions: [1] });
    }
    expect(await adapter.deleteHeldWorkOrder('wo-1', 'b'.repeat(64))).toEqual({ outcome: 'refused' });
    expect(await adapter.deleteHeldWorkOrder('wo-1', record.requestDigest)).toEqual({ outcome: 'deleted' });
    expect(await adapter.deleteHeldWorkOrder('wo-1', record.requestDigest)).toEqual({ outcome: 'not-found' });
    expect(await adapter.listHeldWorkOrders()).toEqual({ outcome: 'ok', records: [] });
  });

  it('keeps the original heldAtIso and writes nothing when an identical held request is recorded again', async () => {
    const adapter = new HeldWorkOrderRepositoryAdapter({ stateDir });
    const record = intentRecord();
    await adapter.recordHoldIntent(record);
    await adapter.completeHoldIntent({ intentId: record.intentId, workOrderId: 'wo-1', requestDigest: record.requestDigest });
    const before = await fs.readFile(filePath(), 'utf8');
    const later = { ...record, heldAtIso: '2026-11-07T12:00:00.000Z' };
    const again = await adapter.recordHoldIntent(later);
    expect(again.outcome).toBe('already-held');
    expect(again.outcome === 'already-held' && again.record.heldAtIso).toBe('2026-11-07T10:00:00.000Z');
    expect(await fs.readFile(filePath(), 'utf8')).toBe(before);
  });

  it('recovers an unfinished hold intent on replay with matching workOrderId and requestDigest', async () => {
    const record = intentRecord();
    await new HeldWorkOrderRepositoryAdapter({ stateDir }).recordHoldIntent(record);
    // A new adapter instance stands for the process that replays after a crash.
    const replay = new HeldWorkOrderRepositoryAdapter({ stateDir });
    const before = await fs.readFile(filePath(), 'utf8');
    expect(await replay.recordHoldIntent(record)).toEqual({ outcome: 'recorded', record });
    expect(await fs.readFile(filePath(), 'utf8')).toBe(before);
    expect(
      await replay.completeHoldIntent({ intentId: record.intentId, workOrderId: 'wo-1', requestDigest: record.requestDigest }),
    ).toEqual({ outcome: 'held', record: { ...record, stage: 'held' } });
    expect(await replay.listHeldWorkOrders()).toEqual({ outcome: 'ok', records: [{ ...record, stage: 'held' }] });
  });

  it('refuses before writing when a failed hold intent is retried with a changed workOrderId or changed request digest (F129)', async () => {
    const adapter = new HeldWorkOrderRepositoryAdapter({ stateDir });
    const record = intentRecord();
    await adapter.recordHoldIntent(record);
    const before = await fs.readFile(filePath(), 'utf8');

    const otherWorkOrder = intentRecord({ workOrderId: 'wo-2', intentId: record.intentId });
    expect(await adapter.recordHoldIntent(otherWorkOrder)).toEqual({ outcome: 'refused', reason: 'intent-digest-mismatch' });

    const mutated = intentRecord({
      requestDigest: computeRegisterWorkOrderRequestDigest('wo-1', { ...REQUEST, ownedPaths: ['packages/b'] }, 'brief-req-01'),
    });
    expect(mutated.requestDigest).not.toBe(record.requestDigest);
    expect(await adapter.recordHoldIntent(mutated)).toEqual({ outcome: 'refused', reason: 'intent-digest-mismatch' });

    const otherIntent = intentRecord({ intentId: 'another-intent' });
    expect(await adapter.recordHoldIntent(otherIntent)).toEqual({ outcome: 'refused', reason: 'intent-digest-mismatch' });

    expect(
      await adapter.completeHoldIntent({ intentId: record.intentId, workOrderId: 'wo-2', requestDigest: record.requestDigest }),
    ).toEqual({ outcome: 'refused', reason: 'intent-digest-mismatch' });
    expect(
      await adapter.completeHoldIntent({ intentId: record.intentId, workOrderId: 'wo-1', requestDigest: 'c'.repeat(64) }),
    ).toEqual({ outcome: 'refused', reason: 'intent-digest-mismatch' });
    expect(
      await adapter.completeHoldIntent({ intentId: 'unknown-intent', workOrderId: 'wo-9', requestDigest: record.requestDigest }),
    ).toEqual({ outcome: 'refused', reason: 'intent-not-found' });

    expect(await fs.readFile(filePath(), 'utf8')).toBe(before);
  });

  it('refuses a held work order recorded again with a changed request', async () => {
    const adapter = new HeldWorkOrderRepositoryAdapter({ stateDir });
    const record = intentRecord();
    await adapter.recordHoldIntent(record);
    await adapter.completeHoldIntent({ intentId: record.intentId, workOrderId: 'wo-1', requestDigest: record.requestDigest });
    const mutated = intentRecord({
      requestDigest: computeRegisterWorkOrderRequestDigest('wo-1', { ...REQUEST, taskId: 'task-2' }, 'brief-req-01'),
    });
    expect(await adapter.recordHoldIntent(mutated)).toEqual({ outcome: 'refused', reason: 'held-request-mismatch' });
  });

  it('refuses an invalid or settled record as invalid-record', async () => {
    const adapter = new HeldWorkOrderRepositoryAdapter({ stateDir });
    expect(await adapter.recordHoldIntent({ ...intentRecord(), requestDigest: 'not-hex' })).toEqual({
      outcome: 'refused',
      reason: 'invalid-record',
    });
    expect(await adapter.recordHoldIntent({ ...intentRecord(), stage: 'held' })).toEqual({
      outcome: 'refused',
      reason: 'invalid-record',
    });
    expect(await adapter.recordHoldIntent(null as never)).toEqual({ outcome: 'refused', reason: 'invalid-record' });
  });

  it('reports a corrupt file, a tampered digest and a duplicate as unreadable, leaving the bytes alone', async () => {
    const adapter = new HeldWorkOrderRepositoryAdapter({ stateDir });
    const record = { ...intentRecord(), stage: 'held' as const };
    const cases: string[] = [
      '{ not json',
      '{}',
      JSON.stringify([{ ...record, schemaVersion: 1, requestDigest: 'not-hex' }]),
      JSON.stringify([{ ...record, schemaVersion: 1 }, { ...record, schemaVersion: 1 }]),
      JSON.stringify([{ ...record, schemaVersion: 2 }]),
    ];
    for (const bytes of cases) {
      await fs.writeFile(filePath(), bytes, 'utf8');
      expect(await adapter.listHeldWorkOrders()).toEqual({ outcome: 'unreadable' });
      expect(await adapter.findByWorkOrderId('wo-1')).toEqual({ outcome: 'unreadable' });
      expect(await adapter.recordHoldIntent(intentRecord({ workOrderId: 'wo-3' }))).toEqual({
        outcome: 'refused',
        reason: 'store-unavailable',
      });
      expect(await fs.readFile(filePath(), 'utf8')).toBe(bytes);
    }
    await expect(fs.readdir(stateDir)).resolves.not.toContain('quarantine');
  });

  it('refuses store-full at the bound and reports an over-bound file as unreadable', async () => {
    const records = Array.from({ length: 1000 }, (_, index) => {
      const record = intentRecord({ workOrderId: `wo-${index}` });
      return { ...record, stage: 'held' as const };
    });
    expect(duplicateHeldWorkOrderKeyError(records)).toBeNull();
    expect(duplicateHeldWorkOrderKeyError([...records, intentRecord({ workOrderId: 'wo-extra' })])).not.toBeNull();
    await fs.writeFile(filePath(), JSON.stringify(records.map((record) => ({ ...record, schemaVersion: 1 }))), 'utf8');
    const adapter = new HeldWorkOrderRepositoryAdapter({ stateDir });
    expect(await adapter.recordHoldIntent(intentRecord({ workOrderId: 'wo-extra' }))).toEqual({
      outcome: 'refused',
      reason: 'store-full',
    });
    const over = [...records, { ...intentRecord({ workOrderId: 'wo-extra' }), stage: 'held' as const }];
    await fs.writeFile(filePath(), JSON.stringify(over.map((record) => ({ ...record, schemaVersion: 1 }))), 'utf8');
    expect(await adapter.listHeldWorkOrders()).toEqual({ outcome: 'unreadable' });
  });

  it('refuses store-full before a write that would leave the file past the read limit, and the store stays readable', { timeout: 60_000 }, async () => {
    const heldRecord = (index: number): HeldWorkOrderRecord => {
      const request: HeldWorkOrderRequestSnapshot = {
        ...REQUEST,
        ownedPaths: Array.from({ length: MAX_OWNED_PATHS }, (_, path) => `${index}-${path}-`.padEnd(MAX_REPO_REL_PATH_LENGTH, 'a')),
      };
      const workOrderId = `wo-${index}`;
      const requestDigest = computeRegisterWorkOrderRequestDigest(workOrderId, request, 'brief-req-01');
      return { ...intentRecord({ workOrderId, requestDigest, request }), stage: 'held' };
    };
    const rows: Record<string, unknown>[] = [];
    for (let index = 0; ; index += 1) {
      const row = { ...heldRecord(index), schemaVersion: 1 };
      if (Buffer.byteLength(`${JSON.stringify([...rows, row], null, 2)}\n`, 'utf8') > STORE_FILE_MAX_BYTES) {
        break;
      }
      rows.push(row);
    }
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(64);
    const stored = `${JSON.stringify(rows, null, 2)}\n`;
    await fs.writeFile(filePath(), stored, 'utf8');

    const adapter = new HeldWorkOrderRepositoryAdapter({ stateDir });
    const beforeListing = await adapter.listHeldWorkOrders();
    expect(beforeListing.outcome === 'ok' && beforeListing.records.length).toBe(rows.length);

    const overflow: HeldWorkOrderRecord = { ...heldRecord(rows.length), stage: 'intent' };
    expect(await adapter.recordHoldIntent(overflow)).toEqual({ outcome: 'refused', reason: 'store-full' });
    expect(await fs.readFile(filePath(), 'utf8')).toBe(stored);
    expect(await adapter.listHeldWorkOrders()).toEqual(beforeListing);
  });
});
