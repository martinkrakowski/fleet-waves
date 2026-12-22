import { describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type { HeldWorkOrderRecord } from '../../../domain/held-work-order.js';
import type { HeldWorkOrderLookupResult } from '../../ports/out/HeldWorkOrderRepositoryPort.out-port.js';
import { DropHeldWorkOrderUseCase } from '../DropHeldWorkOrderUseCase.use-case.js';

const DIGEST = 'a'.repeat(64);
const HELD = {
  workOrderId: 'wo-drop',
  requestDigest: DIGEST,
  stage: 'held',
  heldAtIso: '2026-11-07T10:00:00.000Z',
  blockerKind: 'open-pr',
  blockerId: '42',
} as HeldWorkOrderRecord;

type Deleted = { readonly outcome: 'deleted' | 'not-found' | 'refused' };

function setup(options: {
  readonly found?: () => HeldWorkOrderLookupResult;
  readonly registered?: () => WorkOrderRecord | null;
  readonly deleted?: () => Deleted;
} = {}) {
  const deletes: string[][] = [];
  const useCase = new DropHeldWorkOrderUseCase({
    heldRepo: {
      findByWorkOrderId: async () => (options.found ?? (() => ({ outcome: 'found', record: HELD }) as const))(),
      deleteHeldWorkOrder: async (workOrderId, requestDigest) => {
        deletes.push([workOrderId, requestDigest]);
        return (options.deleted ?? (() => ({ outcome: 'deleted' }) as const))();
      },
    },
    workOrderRepo: { findWorkOrderById: async () => (options.registered ?? (() => null))() },
  });
  return { drop: (workOrderId = 'wo-drop') => useCase.dropHeldWorkOrder({ workOrderId }), deletes };
}

function fail(): never {
  throw new Error('store failure');
}

describe('DropHeldWorkOrderUseCase', () => {
  it('deletes the held record by the digest it read and answers what was removed', async () => {
    const { drop, deletes } = setup();
    expect(await drop()).toEqual({
      outcome: 'dropped',
      workOrderId: 'wo-drop',
      heldAtIso: '2026-11-07T10:00:00.000Z',
      blockerKind: 'open-pr',
      blockerId: '42',
      requestDigest: DIGEST,
    });
    expect(deletes).toEqual([['wo-drop', DIGEST]]);
  });

  it.each([
    ['an id that is not a work order id', {}, 'a/b', { outcome: 'refused', reason: 'invalid-request' }],
    ['no held record, whatever the work order store does', { found: () => ({ outcome: 'not-found' }) as const, registered: fail }, 'wo-drop', { outcome: 'not-found' }],
    ['a held store that cannot be read', { found: () => ({ outcome: 'unreadable' }) as const }, 'wo-drop', { outcome: 'refused', reason: 'unreadable' }],
    ['a held store that throws', { found: fail }, 'wo-drop', { outcome: 'refused', reason: 'unreadable' }],
    ['a work order store that throws', { registered: fail }, 'wo-drop', { outcome: 'refused', reason: 'unreadable' }],
    ['a registration still being written, whatever the work order store does', { found: () => ({ outcome: 'found', record: { ...HELD, stage: 'intent' } }) as const, registered: fail }, 'wo-drop', { outcome: 'refused', reason: 'not-held' }],
    ['a work order that is registered', { registered: () => ({ workOrderId: 'wo-drop' }) as unknown as WorkOrderRecord }, 'wo-drop', { outcome: 'refused', reason: 'already-registered' }],
  ])('deletes nothing for %s', async (_label, options, workOrderId, expected) => {
    const { drop, deletes } = setup(options);
    expect(await drop(workOrderId)).toEqual(expected);
    expect(deletes).toEqual([]);
  });

  it.each([
    ['refuses', () => ({ outcome: 'refused' }) as const, { outcome: 'refused', reason: 'not-dropped' }],
    ['throws', fail, { outcome: 'refused', reason: 'not-dropped' }],
    ['finds nothing any more', () => ({ outcome: 'not-found' }) as const, { outcome: 'not-found' }],
  ])('never answers dropped when the delete %s', async (_label, deleted, expected) => {
    const { drop, deletes } = setup({ deleted });
    expect(await drop()).toEqual(expected);
    expect(deletes).toHaveLength(1);
  });
});
