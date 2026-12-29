/**
 * DoctorNtfyAdapter implements DoctorNotifierPort: one bland ntfy message per finding under the
 * publisher id `fleet-v2-sentinel`. The text is built here from ids and codes only (project id,
 * invariant id, suggested action, escalated or not), never log text, a path or a secret. The
 * bearer token is read from the publisher's own token file on every send, held in that call's
 * local scope, and never appears on a command line, in an error or in a returned value. The
 * endpoint is `https:` anywhere or `http:` to loopback only. Never throws.
 */

import { types } from 'node:util';

import type { OwnerNotificationDeliveryFailureCode } from '@fleet/operator-coordination';
import { containsSecretShape, snapshotPlainData, type IsProxy } from '@fleet/shared';

import type {
  DoctorNotification,
  DoctorNotifierPort,
  DoctorNotifyResult,
} from '../../application/ports/out/DoctorNotifierPort.out-port.js';
import { INVARIANT_IDS } from '../../domain/invariant-checks.js';
import { DOCTOR_ACTION_MENU } from '../../domain/invariant-doctor.js';
import { checkOtlpEndpoint, readOtlpTokenFile } from './OtlpHttpTransport.helper.js';

/** The ntfy publisher id of the invariant sentinel and its doctor. */
export const DOCTOR_NTFY_PUBLISHER = 'fleet-v2-sentinel';

export interface DoctorNtfyOptions {
  /** The shared topic URL. `https:` anywhere, `http:` only to loopback. */
  readonly endpoint: string;
  /** Path of the publisher's own token file. */
  readonly tokenFile: string;
  readonly publisherId?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly isProxy?: IsProxy;
}

const NOTIFICATION_LIMITS = { maxDepth: 2, maxKeys: 8, maxArrayLength: 4, maxNodes: 16, maxStringLength: 256 } as const;
const NOTIFICATION_KEYS = ['projectId', 'invariantId', 'action', 'escalated'];
const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PUBLISHER_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DEFAULT_TIMEOUT_MS = 5000;

/** The largest ntfy send timeout in milliseconds; a larger value is refused. */
export const MAX_NTFY_TIMEOUT_MS = 60_000;

const refused = (reasonCode: string): DoctorNotifyResult => ({ outcome: 'refused', reasonCode });

function isAbort(error: unknown): boolean {
  const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
  return name === 'AbortError' || name === 'TimeoutError';
}

/** The shared ntfy HTTP send options used by the doctor and owner-alert adapters. */
export interface NtfyHttpSendOptions {
  readonly endpoint: string;
  readonly tokenFile: string;
  readonly title: string;
  readonly body: string;
  readonly tags?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export type NtfyHttpSendResult =
  | { readonly outcome: 'sent' }
  | { readonly outcome: 'refused'; readonly reasonCode: OwnerNotificationDeliveryFailureCode };

/**
 * One ntfy POST behind the validated endpoint and per-send bearer-token rules.
 * The token stays in this call's local scope; no result or error carries it or
 * the response body. Never throws.
 */
export async function postNtfyText(options: NtfyHttpSendOptions): Promise<NtfyHttpSendResult> {
  try {
    const checked = checkOtlpEndpoint(options.endpoint);
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (
      !checked.ok ||
      typeof options.tokenFile !== 'string' ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > MAX_NTFY_TIMEOUT_MS
    ) {
      return { outcome: 'refused', reasonCode: 'not-configured' };
    }
    // The token is read per send and stays in this scope; it is in no return value or error.
    const token = readOtlpTokenFile(options.tokenFile);
    if (!token.ok) {
      return { outcome: 'refused', reasonCode: token.reason };
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${token.token}`,
      'content-type': 'text/plain; charset=utf-8',
      'x-title': options.title,
    };
    if (options.tags !== undefined) {
      headers.tags = options.tags;
    }
    let response: Response;
    try {
      response = await (options.fetchImpl ?? fetch)(checked.url.toString(), {
        method: 'POST',
        headers,
        body: options.body,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
    } catch (error) {
      return { outcome: 'refused', reasonCode: isAbort(error) ? 'timeout' : 'unreachable' };
    }
    const status = response.status;
    // The body is never read: the unread stream is cancelled so no connection
    // is leaked. The cancel is deferred (a synchronous throw becomes a
    // rejection), not awaited, and never changes the outcome — a delivered 2xx
    // message stays `sent` even if the cancel throws, rejects or never settles.
    void Promise.resolve()
      .then(() => response.body?.cancel())
      .catch(() => undefined);
    if (status >= 200 && status < 300) {
      return { outcome: 'sent' };
    }
    if (status === 401 || status === 403) {
      return { outcome: 'refused', reasonCode: 'unauthorized' };
    }
    if (status >= 500 && status < 600) {
      return { outcome: 'refused', reasonCode: 'server-error' };
    }
    return { outcome: 'refused', reasonCode: 'rejected' };
  } catch {
    return { outcome: 'refused', reasonCode: 'unreachable' };
  }
}

const DOCTOR_TRANSPORT_CODES: readonly string[] = ['unauthorized', 'rejected', 'server-error', 'unreachable'];

export class DoctorNtfyAdapter implements DoctorNotifierPort {
  private readonly url: URL | null;
  private readonly publisherId: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly isProxy: IsProxy;

  constructor(private readonly options: DoctorNtfyOptions) {
    const checked = checkOtlpEndpoint(options.endpoint);
    this.url = checked.ok ? checked.url : null;
    this.publisherId = options.publisherId ?? DOCTOR_NTFY_PUBLISHER;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.isProxy = options.isProxy ?? types.isProxy;
  }

  async notify(notification: DoctorNotification): Promise<DoctorNotifyResult> {
    try {
      if (
        this.url === null ||
        typeof this.options.tokenFile !== 'string' ||
        !PUBLISHER_PATTERN.test(this.publisherId) ||
        !Number.isSafeInteger(this.timeoutMs) ||
        this.timeoutMs < 1
      ) {
        return refused('not-configured');
      }
      const text = this.messageFor(notification);
      if (text === null) {
        return refused('invalid-input');
      }
      const result = await postNtfyText({
        endpoint: this.options.endpoint,
        tokenFile: this.options.tokenFile,
        title: this.publisherId,
        body: text,
        tags: this.publisherId,
        timeoutMs: this.timeoutMs,
        fetchImpl: this.fetchImpl,
      });
      if (result.outcome === 'sent') {
        return { outcome: 'sent' };
      }
      const code = result.reasonCode;
      return refused(DOCTOR_TRANSPORT_CODES.includes(code) ? 'transport-failed' : code);
    } catch {
      return refused('transport-failed');
    }
  }

  /** The bland status line, or null when the notification is not exactly the closed shape. */
  private messageFor(notification: unknown): string | null {
    if (notification === null || notification === undefined) {
      return null;
    }
    const snapshot = snapshotPlainData(notification, this.isProxy, NOTIFICATION_LIMITS);
    if (!snapshot.ok || typeof snapshot.value !== 'object' || snapshot.value === null || Array.isArray(snapshot.value)) {
      return null;
    }
    const record = snapshot.value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length !== NOTIFICATION_KEYS.length || !NOTIFICATION_KEYS.every((key) => keys.includes(key))) {
      return null;
    }
    const { projectId, invariantId, action, escalated } = record;
    if (
      typeof projectId !== 'string' ||
      !PROJECT_ID_PATTERN.test(projectId) ||
      containsSecretShape(projectId) ||
      typeof invariantId !== 'string' ||
      !(INVARIANT_IDS as readonly string[]).includes(invariantId) ||
      typeof action !== 'string' ||
      !(DOCTOR_ACTION_MENU as readonly string[]).includes(action) ||
      typeof escalated !== 'boolean'
    ) {
      return null;
    }
    // A fixed line: no project id, invariant id or action in the text; the attention item carries them.
    return 'Lane Doctor: a sentinel check needs attention';
  }
}
