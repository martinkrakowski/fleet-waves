/**
 * OwnerAlertNtfyAdapter implements OwnerNotificationDeliveryPort over the shared
 * ntfy HTTP transport. Caller-supplied `OwnerNotificationMessage` objects are
 * untrusted: they are snapshotted once with strict bounds, checked against an
 * exact two-key schema, and screened for secret shapes before the token file is
 * read or any request is sent. The bearer token lives only in one send's local
 * scope and never appears in a return value or error. Never throws.
 */

import { types } from 'node:util';

import type {
  OwnerNotificationDeliveryFailureCode,
  OwnerNotificationDeliveryOutcome,
  OwnerNotificationDeliveryPort,
  OwnerNotificationMessage,
} from '@fleet/operator-coordination';
import { containsSecretShape, snapshotPlainData, type IsProxy } from '@fleet/shared';

import { postNtfyText } from './DoctorNtfyAdapter.adapter.js';

/** The ntfy publisher id used for owner alert notifications. */
export const OWNER_ALERT_NTFY_PUBLISHER = 'fleet-v2-alerts';

export interface OwnerAlertNtfyOptions {
  readonly endpoint: string;
  readonly tokenFile: string;
  readonly publisherId?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly isProxy?: IsProxy;
}

const MESSAGE_LIMITS = {
  maxDepth: 2,
  maxKeys: 4,
  maxArrayLength: 1,
  maxNodes: 8,
  maxStringLength: 1024,
} as const;
const MESSAGE_KEYS = ['title', 'body'];
const PUBLISHER_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const MAX_TITLE_LENGTH = 256;
const MAX_BODY_LENGTH = 1024;

const unavailable = (code: OwnerNotificationDeliveryFailureCode): OwnerNotificationDeliveryOutcome => ({
  outcome: 'unavailable',
  code,
  reason: code,
});

function validTitle(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_TITLE_LENGTH &&
    PRINTABLE_ASCII.test(value) &&
    !containsSecretShape(value)
  );
}

function validBody(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_BODY_LENGTH &&
    !value.includes('\0') &&
    !containsSecretShape(value)
  );
}

export class OwnerAlertNtfyAdapter implements OwnerNotificationDeliveryPort {
  private readonly publisherId: string;
  private readonly isProxy: IsProxy;

  constructor(private readonly options: OwnerAlertNtfyOptions) {
    this.publisherId = options.publisherId ?? OWNER_ALERT_NTFY_PUBLISHER;
    this.isProxy = options.isProxy ?? types.isProxy;
  }

  async deliverOwnerNotification(
    message: OwnerNotificationMessage,
  ): Promise<OwnerNotificationDeliveryOutcome> {
    try {
      const parsed = this.parseMessage(message);
      if (parsed === null) {
        return unavailable('invalid-input');
      }
      // The publisher id becomes an HTTP header, so it is checked before the token file is read.
      if (!PUBLISHER_PATTERN.test(this.publisherId)) {
        return unavailable('not-configured');
      }
      const result = await postNtfyText({
        endpoint: this.options.endpoint,
        tokenFile: this.options.tokenFile,
        title: parsed.title,
        body: parsed.body,
        tags: this.publisherId,
        timeoutMs: this.options.timeoutMs,
        fetchImpl: this.options.fetchImpl,
      });
      return result.outcome === 'sent' ? { outcome: 'delivered' } : unavailable(result.reasonCode);
    } catch {
      return unavailable('unreachable');
    }
  }

  /** The two validated text fields, or null when the caller object is not exactly the closed shape. */
  private parseMessage(message: unknown): { readonly title: string; readonly body: string } | null {
    if (message === null || message === undefined) {
      return null;
    }
    const snapshot = snapshotPlainData(message, this.isProxy, MESSAGE_LIMITS);
    if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null || Array.isArray(snapshot.value)) {
      return null;
    }
    const record = snapshot.value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length !== MESSAGE_KEYS.length || !MESSAGE_KEYS.every((key) => keys.includes(key))) {
      return null;
    }
    const { title, body } = record;
    return validTitle(title) && validBody(body) ? { title, body } : null;
  }
}
