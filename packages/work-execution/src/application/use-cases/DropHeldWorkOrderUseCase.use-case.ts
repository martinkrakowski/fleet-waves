/**
 * DropHeldWorkOrderUseCase: withdraws one held registration, so the conductor
 * never registers it later. It removes the held record and nothing else.
 *
 * The delete names the digest of the record that was read, so a record replaced
 * in between is left alone. Every doubt is a refusal: only a `deleted` answer of
 * the store is `dropped`.
 */

import { ID_TOKEN_PATTERN } from '../../domain/held-work-order.js';
import type {
  DropHeldWorkOrderPort,
  DropHeldWorkOrderRefusal,
  DropHeldWorkOrderRequest,
  DropHeldWorkOrderResult,
} from '../ports/in/DropHeldWorkOrderPort.in-port.js';
import type { HeldWorkOrderRepositoryPort } from '../ports/out/HeldWorkOrderRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';

export interface DropHeldWorkOrderDependencies {
  readonly heldRepo: Pick<HeldWorkOrderRepositoryPort, 'findByWorkOrderId' | 'deleteHeldWorkOrder'>;
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById'>;
}

function refused(reason: DropHeldWorkOrderRefusal): DropHeldWorkOrderResult {
  return { outcome: 'refused', reason };
}

export class DropHeldWorkOrderUseCase implements DropHeldWorkOrderPort {
  constructor(private readonly deps?: DropHeldWorkOrderDependencies) {}

  async dropHeldWorkOrder({ workOrderId }: DropHeldWorkOrderRequest): Promise<DropHeldWorkOrderResult> {
    if (!this.deps) {
      throw new Error('Not implemented: DropHeldWorkOrderUseCase');
    }
    if (!ID_TOKEN_PATTERN.test(workOrderId)) {
      return refused('invalid-request');
    }

    let found;
    try {
      found = await this.deps.heldRepo.findByWorkOrderId(workOrderId);
    } catch {
      return refused('unreadable');
    }
    if (found.outcome === 'not-found') {
      return { outcome: 'not-found' };
    }
    if (found.outcome !== 'found') {
      return refused('unreadable');
    }
    const { stage, requestDigest, heldAtIso, blockerKind, blockerId } = found.record;
    if (stage !== 'held') {
      return refused('not-held');
    }
    let registered;
    try {
      registered = await this.deps.workOrderRepo.findWorkOrderById(workOrderId);
    } catch {
      return refused('unreadable');
    }
    if (registered !== null) {
      return refused('already-registered');
    }

    let deleted;
    try {
      deleted = await this.deps.heldRepo.deleteHeldWorkOrder(workOrderId, requestDigest);
    } catch {
      return refused('not-dropped');
    }
    if (deleted.outcome === 'not-found') {
      return { outcome: 'not-found' };
    }
    return deleted.outcome === 'deleted'
      ? { outcome: 'dropped', workOrderId, heldAtIso, blockerKind, blockerId, requestDigest }
      : refused('not-dropped');
  }
}
