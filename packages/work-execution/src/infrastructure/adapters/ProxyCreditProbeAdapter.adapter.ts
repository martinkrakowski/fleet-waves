/**
 * The provider credit balance through the host-side key proxy (SPEND-1B).
 *
 * The proxy adds the provider key on egress: this adapter never reads, sends
 * or returns a credential, and the endpoint never crosses a port, an attention
 * item or a log line. One bounded `GET <baseUrl>/credits` inside a deadline is
 * the whole read: redirects are refused, the body is capped, and every failure
 * is `unavailable`, never zero.
 *
 * This adapter is the platform's only credit transport. The application layer
 * receives the reading through the credit probe it owns, so no network call
 * happens outside infrastructure.
 */

import { readInvariantCredit } from './InvariantSeatCreditProbe.helper.js';

/** The largest credit body the probe reads, in bytes. */
export const PROXY_CREDIT_BODY_MAX_BYTES = 64 * 1024;

/** The operator variable naming the key proxy that adds the provider key. */
export const CREDIT_PROXY_BASE_URL_VAR = 'FLEET_REVIEW_API_BASE_URL';

export interface ProxyCreditProbeOptions {
  /** The key proxy's base URL. It carries no credential. */
  readonly baseUrl: string;
  /** The HTTP transport (tests only); production uses the global fetch. */
  readonly fetchImpl?: typeof fetch;
}

/**
 * The key proxy's base URL when it is usable as an endpoint; undefined when it
 * is absent, blank, not a URL, not http(s) or carries embedded credentials.
 * A credential belongs in the proxy's key file, never in a configured URL.
 */
export function resolveCreditProxyBaseUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return undefined;
  }
  return trimmed;
}

/**
 * The credit probe over the key proxy. The balance is read within the
 * caller's deadline; an unreadable proxy is `unavailable`, never zero.
 */
export class ProxyCreditProbeAdapter {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch | undefined;

  constructor(options: ProxyCreditProbeOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl;
  }

  /** The remaining balance in dollars, or unavailable. Never throws. */
  async readCredit(
    timeoutMs: number,
  ): Promise<{ readonly usd: number } | { readonly unavailable: true }> {
    return readInvariantCredit((deadlineMs) => this.readBalance(deadlineMs), timeoutMs);
  }

  /** One bounded credit read: the remaining balance in dollars, or undefined. */
  private async readBalance(timeoutMs: number): Promise<number | undefined> {
    const doFetch = this.fetchImpl ?? globalThis.fetch;
    if (typeof doFetch !== 'function') {
      return undefined;
    }
    const response = await doFetch(`${this.baseUrl}/credits`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    if (!response.ok) {
      return undefined;
    }
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > PROXY_CREDIT_BODY_MAX_BYTES) {
      return undefined;
    }
    const text = await response.text();
    if (text.length > PROXY_CREDIT_BODY_MAX_BYTES) {
      return undefined;
    }
    const data = (JSON.parse(text) as { data?: { total_credits?: unknown; total_usage?: unknown } }).data;
    const total = data?.total_credits;
    const used = data?.total_usage;
    return typeof total === 'number' && typeof used === 'number' ? total - used : undefined;
  }
}
