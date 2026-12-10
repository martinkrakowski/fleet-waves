/**
 * RelayTransportAdapter implements RelayTransportPort over the harness notice
 * channel, an injected deliverer, or a local outbox directory.
 *
 * The receipt returned here proves delivery only. A successful send is never
 * recorded as a recipient response: acceptance is a separate, recorded fact
 * that only the acknowledgement port establishes. A notice that cannot be
 * written or handed over returns a delivery gap with its reason rather than a
 * fabricated receipt.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { writeJsonAtomically } from './file-store.js';

import type {
  RelayDeliveryOutcome,
  RelayNoticeRequest,
  RelayTransportPort,
} from '../../application/ports/out/RelayTransportPort.out-port.js';

export type RelayDeliverer = (
  request: RelayNoticeRequest,
) => Promise<RelayDeliveryOutcome | void> | RelayDeliveryOutcome | void;

export interface RelayTransportAdapterOptions {
  /** Harness notice channel; its successful return is the transport receipt. */
  readonly deliver?: RelayDeliverer;
  /** Local outbox used when no deliverer is configured. */
  readonly outboxDir?: string;
}

const SAFE_ID = /^[A-Za-z0-9._-]+$/;
const UNSAFE_ID = /[^A-Za-z0-9._-]/g;
const MAX_SAFE_ID_LENGTH = 128;

/**
 * The outbox file name for an id. A short id made of safe characters keeps its
 * own name. Any other id gets a readable prefix plus a digest of the exact id,
 * joined by `~` (never present in a safe id), so distinct ids stay distinct.
 */
export function safeOutboxFileName(id: string): string {
  if (SAFE_ID.test(id) && id !== '.' && id !== '..' && id.length <= MAX_SAFE_ID_LENGTH) {
    return `${id}.json`;
  }
  const digest = createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 16);
  const prefix = id.replace(UNSAFE_ID, '-').slice(0, 64) || 'id';
  return `${prefix}~${digest}.json`;
}

function gap(reason: string): RelayDeliveryOutcome {
  return { outcome: 'delivery-gap', reason };
}

/** A gap always carries a reason, even when the channel omits one. */
function readReason(receipt: unknown, fallback: string): string {
  const reason = (receipt as { reason?: unknown }).reason;
  return typeof reason === 'string' && reason.trim().length > 0 ? reason : fallback;
}

export class RelayTransportAdapter implements RelayTransportPort {
  constructor(private readonly options: RelayTransportAdapterOptions = {}) {}

  async deliverRelayNotice(request: RelayNoticeRequest): Promise<RelayDeliveryOutcome> {
    let notice: RelayNoticeRequest;
    try {
      const fields = {
        requestId: request?.requestId,
        projectId: request?.projectId,
        recipientId: request?.recipientId,
        summary: request?.summary,
      };
      for (const [field, value] of Object.entries(fields)) {
        if (typeof value !== 'string' || value.trim().length === 0) {
          return gap(`a relay notice requires a non-empty ${field}`);
        }
      }
      notice = {
        requestId: fields.requestId.trim(),
        projectId: fields.projectId.trim(),
        recipientId: fields.recipientId.trim(),
        summary: fields.summary.trim(),
      };
    } catch (error) {
      return gap(
        `a relay notice could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const { deliver, outboxDir } = this.options;
    if (deliver !== undefined) {
      try {
        const receipt = await deliver(notice);
        if (
          typeof receipt === 'object' &&
          receipt !== null &&
          (receipt as RelayDeliveryOutcome).outcome === 'delivery-gap'
        ) {
          return gap(readReason(receipt, 'relay channel reported a delivery gap'));
        }
        return { outcome: 'delivered' };
      } catch (error) {
        return gap(
          `relay delivery failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (outboxDir !== undefined && outboxDir.trim().length > 0) {
      try {
        await writeJsonAtomically(join(outboxDir, safeOutboxFileName(notice.requestId)), notice);
        return { outcome: 'delivered' };
      } catch (error) {
        return gap(
          `relay outbox write failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return gap(`no relay transport boundary is configured for ${notice.requestId}`);
  }
}
